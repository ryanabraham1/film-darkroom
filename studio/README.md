# Darkroom

A photo editor for RAW files that runs in the browser: a library, the usual developing tools, masks, healing and
export, with film simulated per pixel by the engine in [`film-engine`](../film-engine).

**Use it:** https://ryanabraham1.github.io/film-darkroom/. It needs a browser with WebGPU: a current Chrome or Edge
on Windows, macOS or Linux, or Safari 26. On Linux, Chrome may need `chrome://flags/#enable-unsafe-webgpu`. Photos and
edits stay in the browser; nothing is uploaded.

## How a photo is made

1. **Decode.** LibRaw turns the RAW file into linear Rec. 2020 scene light. A photo starts as bright as the camera's
   own JPEG.
2. **Scene.** Crop, lens corrections, healing, noise reduction, white balance (in the camera's own channels), light,
   presence, sharpening and masks. These act on light, before any film, as a filter on the lens would.
3. **Film.** The engine exposes the film's layers with that light, develops them, and prints or scans the result:
   spectral sensitivity, characteristic curves, inter-layer effects, halation, grain and MTF at the real size of the
   chosen format. Where the camera's sensitivity has been measured, the engine also uses it. Without a film, a plain
   logistic curve takes its place.
4. **Finish.** Tone curves, color mixer, grading, calibration, vignette. These act on the finished print.

At 100% and on export, the engine works on the full-size photo in tiles that match exactly at their edges.

## What is and is not measured

- 60 films. The 49 from Fotufilm are as they published them. The 11 added here (Portra 160 and 800, Vision3 50D and
  200T, CineStill 50D, Velvia 100, T-MAX 400 and P3200, Delta 100 and 400, Pan F Plus) take their characteristic
  curves, base density and spectral sensitivity from the makers' data sheets. What makers do not publish (dye coupling,
  halation, crystal shapes, some grain and sharpness figures) is carried over from the nearest film that was already
  here, or chosen between its neighbors. [`tools/film-data`](../tools/film-data) has the numbers and the script.
- CineStill 50D is Vision3 50D with the halation of CineStill 400D. That is a stand-in, not a measurement.
- The Canon EOS R8 uses the sensor measurements of the R6 Mark II, the R50 those of the R10 and the R5 C those of the
  R5: nobody has published theirs, and the color matrices LibRaw has for each pair are identical.
- Nothing here has been compared with real rolls of film shot beside a digital camera.
- An HDR (HEIF preview) RAW file has no JPEG to match, so its starting brightness is an estimate.

Not included: AI tools, automatic perspective, lens profiles by model, panorama and HDR merging, soft proofing, video.

## Build

Build the engine for WebAssembly and the RAW decoder first (`film-engine/README.md`, `tools/build-raw-wasm.sh`,
`tools/sync-web-vogel.py`), so that `web/public/vogel` and `web/public/raw` exist. Then:

```sh
cd studio
npm install
npm run assets   # gathers the engine, decoder, films, cameras and licenses into public/
npm test
npm run dev      # or: npm run build
npm run publish  # builds, and puts dist/ on the gh-pages branch
```
