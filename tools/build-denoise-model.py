#!/usr/bin/env python3
"""Builds the video denoiser the studio runs, as ONNX with half-precision weights.

The network is NAFNet (Chen et al., ECCV 2022), its SIDD weights with 32 channels, by megvii-research under the MIT
license. The weights are read from a GGUF copy of them; the graph is written here from the paper's description.

    pip install onnx numpy gguf
    python3 tools/build-denoise-model.py [weights.gguf]

Without a path the weights are downloaded. Writes studio/public/models/nafnet-sidd-32.onnx.
"""
import hashlib
import pathlib
import sys
import tempfile
import urllib.request

import numpy as np
import onnx
from gguf import GGUFReader
from onnx import TensorProto, helper, numpy_helper

URL = "https://huggingface.co/shiwano/nafnet-gguf/resolve/main/nafnet-sidd-width32-f16.gguf"
SHA256 = "9ca6c422abfc56796240616290cfb8a1b59a7054295be52dd5eeabf06a60f898"
OUT = pathlib.Path(__file__).resolve().parent.parent / "studio/public/models/nafnet-sidd-32.onnx"
ENCODERS, MIDDLE, DECODERS = [2, 2, 4, 8], 12, [2, 2, 2, 2]


def weights(path: str) -> dict[str, np.ndarray]:
    data = pathlib.Path(path).read_bytes()
    found = hashlib.sha256(data).hexdigest()
    if found != SHA256:
        raise SystemExit(f"These are not the weights this was written for (sha256 {found}).")
    # GGUF lists the fastest axis first, the other way round from everything else; the data itself is in the usual order.
    return {t.name: np.array(t.data).reshape([int(n) for n in reversed(t.shape)]) for t in GGUFReader(path).tensors}


class Graph:
    def __init__(self, w: dict[str, np.ndarray]):
        self.w, self.nodes, self.constants, self.n = w, [], {}, 0

    def constant(self, name: str, value: np.ndarray) -> str:
        self.constants.setdefault(name, numpy_helper.from_array(value, name))
        return name

    def op(self, kind: str, inputs: list[str], outputs: int = 1, **attributes):
        self.n += 1
        names = [f"t{self.n}_{i}" for i in range(outputs)]
        self.nodes.append(helper.make_node(kind, inputs, names, name=f"{kind}{self.n}", **attributes))
        return names[0] if outputs == 1 else names

    def conv(self, x: str, name: str, **attributes) -> str:
        w = self.w[f"{name}.weight"]
        w = (w if w.ndim == 4 else w[:, :, None, None]).astype(np.float16)
        inputs = [x, self.constant(f"{name}.weight", w)]
        if f"{name}.bias" in self.w:
            inputs.append(self.constant(f"{name}.bias", self.w[f"{name}.bias"].astype(np.float16)))
        k = w.shape[2]
        return self.op("Conv", inputs, kernel_shape=[k, k], **attributes)

    def scale(self, name: str) -> str:
        return self.constant(name, self.w[name].reshape(1, -1, 1, 1).astype(np.float16))

    def norm(self, x: str, name: str) -> str:
        """Over the channels of each pixel. In full precision: the squares of half floats run out of room."""
        x = self.op("Cast", [x], to=TensorProto.FLOAT)
        mean = self.op("ReduceMean", [x, self.constant("channels", np.array([1], np.int64))], keepdims=1)
        d = self.op("Sub", [x, mean])
        var = self.op("ReduceMean", [self.op("Mul", [d, d]), "channels"], keepdims=1)
        y = self.op("Div", [d, self.op("Sqrt", [self.op("Add", [var, self.constant("eps", np.array(1e-6, np.float32))])])])
        y = self.op("Cast", [y], to=TensorProto.FLOAT16)
        return self.op("Add", [self.op("Mul", [y, self.scale(f"{name}.weight")]), self.scale(f"{name}.bias")])

    def gate(self, x: str) -> str:
        a, b = self.op("Split", [x], outputs=2, axis=1, num_outputs=2)
        return self.op("Mul", [a, b])

    def block(self, x: str, name: str) -> str:
        wide = self.w[f"{name}.conv2.weight"].shape[0]
        y = self.conv(self.norm(x, f"{name}.norm1"), f"{name}.conv1")
        y = self.gate(self.conv(y, f"{name}.conv2", pads=[1, 1, 1, 1], group=wide))
        y = self.op("Mul", [y, self.conv(self.op("GlobalAveragePool", [y]), f"{name}.sca.1")])
        x = self.op("Add", [x, self.op("Mul", [self.conv(y, f"{name}.conv3"), self.scale(f"{name}.beta")])])
        y = self.gate(self.conv(self.norm(x, f"{name}.norm2"), f"{name}.conv4"))
        return self.op("Add", [x, self.op("Mul", [self.conv(y, f"{name}.conv5"), self.scale(f"{name}.gamma")])])


def build(w: dict[str, np.ndarray]) -> onnx.ModelProto:
    g = Graph(w)
    image = g.op("Cast", ["image"], to=TensorProto.FLOAT16)
    x = g.conv(image, "intro", pads=[1, 1, 1, 1])
    kept = []
    for i, count in enumerate(ENCODERS):
        for k in range(count):
            x = g.block(x, f"encoders.{i}.{k}")
        kept.append(x)
        x = g.conv(x, f"downs.{i}", strides=[2, 2])
    for k in range(MIDDLE):
        x = g.block(x, f"middle_blks.{k}")
    for i, count in enumerate(DECODERS):
        x = g.op("DepthToSpace", [g.conv(x, f"ups.{i}.0")], blocksize=2, mode="CRD")
        x = g.op("Add", [x, kept.pop()])
        for k in range(count):
            x = g.block(x, f"decoders.{i}.{k}")
    x = g.op("Add", [g.conv(x, "ending", pads=[1, 1, 1, 1]), image])
    g.nodes.append(helper.make_node("Cast", [x], ["denoised"], to=TensorProto.FLOAT))
    shape = ["batch", 3, "height", "width"]
    graph = helper.make_graph(
        g.nodes, "nafnet-sidd-32", [helper.make_tensor_value_info("image", TensorProto.FLOAT, shape)],
        [helper.make_tensor_value_info("denoised", TensorProto.FLOAT, shape)], list(g.constants.values()))
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)], ir_version=9, producer_name="film-darkroom")
    model.doc_string = "NAFNet-SIDD-width32, megvii-research, MIT license"
    onnx.checker.check_model(model)
    return model


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else urllib.request.urlretrieve(URL, tempfile.mktemp(suffix=".gguf"))[0]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(build(weights(path)), OUT)
    print(f"{OUT}: {OUT.stat().st_size / 1e6:.0f} MB")
