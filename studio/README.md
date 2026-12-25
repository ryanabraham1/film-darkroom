# Darkroom

A photo and video editor that runs in the browser. For photos: a library, the usual developing tools, masks, healing
and export. For video: a timeline, node-based color grading and export. In both, film is simulated by the engine in
[`film-engine`](../film-engine).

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
While a control is held, the view is drawn as finely as keeps up with the hand, and in full once it rests.

**What is made ahead.** The pictures in the film list come from a table of colors for each film, 25 to a side. A worker
makes these once, on the first visit, and the browser keeps them until the engine or the films change. They leave out
grain, halation and what this camera sees differently. On two photos checked, they were 0.5 from the developed picture
for the median film and 1.9 for the worst (mean Oklab difference × 100, of which about 2 is just visible). Phoenix 200,
a negative seen on a screen, can have no table and is developed. The photos beside the open one are decoded before they
are asked for, and stay on the graphics card as far as there is room (1.1 GB, or 0.4 GB on computers with less than
8 GB). A film that has just been picked is drawn at once without its grain and without what
this camera sees of it, both of which take many times as long as the picture the first time. They follow when nothing
has been touched for about half a second, and exports always have them.

## What is and is not measured

- 60 films. The 49 from Fotufilm are as they published them, but for the orange mask of five Kodak negatives (below).
  The 11 added here (Portra 160 and 800, Vision3 50D and
  200T, CineStill 50D, Velvia 100, T-MAX 400 and P3200, Delta 100 and 400, Pan F Plus) take their characteristic
  curves, base density and spectral sensitivity from the makers' data sheets. What makers do not publish (dye coupling,
  halation, crystal shapes, some grain and sharpness figures) is carried over from the nearest film that was already
  here, or chosen between its neighbors. [`tools/film-data`](../tools/film-data) has the numbers and the script.
- CineStill 50D is Vision3 50D with the halation of CineStill 400D. That is a stand-in, not a measurement.
- The Canon EOS R8 uses the sensor measurements of the R6 Mark II, the R50 those of the R10 and the R5 C those of the
  R5: nobody has published theirs, and the color matrices LibRaw has for each pair are identical.
- Nothing here has been compared with real rolls of film shot beside a digital camera.
- Prints show their own highlights and shadows. **Print tones** can soften both, which screens flatter but no paper does.
- An HDR (HEIF preview) RAW file has no JPEG to match, so its starting brightness is an estimate.

### Checked against

| What | Against | Found |
| --- | --- | --- |
| Characteristic curves, 10 films | the makers' data sheets | 0.000 to 0.010 density rms |
| Dyes, 6 color negatives | the gray spectra on those sheets | 0.001 density rms |
| Sharpness, 5 color negatives | the MTF curves on those sheets | 3.4 points of response rms |
| Kodak still negatives' color correction | gamma ratios Kodak measured on other films of its own (US 6,210,870; US 6,696,232) | set to them, not predicted |
| Grays on color paper | the same steps worked out separately | 0.5 L* rms |
| 24 ColorChecker patches on color paper | the same steps worked out separately, from the patches' measured spectra | about 2 ΔE00 |
| The same patches | [spektrafilm](https://github.com/andreavolpato/spektrafilm), an independent simulation | about 5 ΔE00; on Kodak films the strength of color agrees within 5% |

Curves for films added here were fitted to the same sheets, so for those the first three rows show a good fit, not a
prediction. The last row is two simulations differing, and does not say which is nearer to film.

### Masks

A radial mask has two rings: all of the mask inside the dashed one, none of it outside the other. Both can be dragged
in the photo, and **Feather** is the distance between them.

### Selecting

**Masks → Select** outlines what is under the pointer, and a click selects it: a neck, a shirt, a car, a leaf. A box
dragged around something works too, and people, faces, necks, hair, skin and clothes can be had by name. More clicks
add, Alt takes away, and Shift switches between a part and the whole thing. A click is looked at again from closer by,
and its edge drawn onto the edges in the photo. The selection is then stored as a picture of up to 1536 pixels, so it
costs no more than any other mask while the photo is edited.

### Healing

**Heal** covers what is clicked or painted over, in one stroke for a wire or a scratch. Where to copy from is found by
itself: the place whose surroundings best continue those of the stroke, that is as smooth or rough, holds nothing else
and is not healed itself. Edges running through are matched to the pixel. **/** takes the next best place, and the dark
dot can be dragged to choose one by hand. A retouch that is moved or resized looks again, unless its place was chosen
by hand. Healing takes texture from there and light from around the stroke; **Clone** copies as it is.

Not included for photos: automatic perspective, lens profiles by model, panorama and HDR merging, soft proofing.

## Video

**Edit.** Any number of video and sound tracks; trim, ripple, roll, slip, slide and blade; linked picture and sound;
20 transitions; titles and SRT subtitles; adjustment clips; speed, speed ramps, reverse and freeze frames; placing, cropping, blend
modes and keyframes; attaching titles, pictures and clips to something that moves in the footage; tracking marks; steadying; finding cuts. Sound has fades, crossfades, pan, a tone control and compressor for each
track, and voice cleanup.

**Color.** A graph of nodes for each clip, group and timeline, with versions and stills. Each node has wheels, tone
ranges, exposure zones, curves, hue curves, a color warp, a channel mixer, a color key, windows that follow what is in
them, denoising, effects, a film and a LUT. Parade, waveform, vector and level scopes.

**How color is handled.** Footage is read as the numbers the camera wrote, ten-bit where the browser gives them, and
turned from its own encoding (S-Log3, C-Log2 and 3, V-Log, LogC3 and 4, F-Log, N-Log, D-Log, Apple Log, Log3G10,
Blackmagic, HLG, PQ, Rec. 709 and others) into one working space: Rec. 2020 with a log curve. The encoding is guessed from
the file's name and data, and can be changed. Finished pictures go in and out through the same tone curve, so one that is
not graded comes out as it was.

**Films and LUTs.** Every film can be used on video in two ways. *Color only* develops a lattice of colors once and looks
the picture up in it, which plays in real time. *Whole film* runs each frame through the engine, with its grain and
halation. Films and grades are saved as `.cube` LUTs for any of the encodings above, and `.cube` LUTs from elsewhere are
given the encoding they were made for.

**AI tools**, those for photos included, run on this computer. Cutting out people uses
[MODNet](https://huggingface.co/Xenova/modnet) (Apache-2.0), a clicked object
[EdgeTAM](https://huggingface.co/clickup/edgetam-video-onnx) with its memory (Apache-2.0), and whatever stands out
[RMBG-1.4](https://huggingface.co/briaai/RMBG-1.4) by BRIA AI, which is free for non-commercial use only. Parts of
people in photos are found by [MediaPipe](https://huggingface.co/senty-au/selfie_multiclass_256x256-ONNX)
(Apache-2.0). These four are downloaded from Hugging Face the first time they are used, which for selecting in photos
is 58 MB; pictures are never sent. Denoising uses [NAFNet](https://github.com/megvii-research/NAFNet) (MIT), served
with the app, and voices [RNNoise](https://github.com/xiph/rnnoise).

**Limits.** Which files open and which formats can be written depends on the browser's own codecs: ProRes and camera RAW
video do not open, and H.265 only where the computer decodes it. Export is eight-bit and standard range. Chrome on Linux
cannot write AAC, so sound there is Opus. There is no multicam, no compositing page and no project sharing.
Footage stays where it is on disk where the browser allows that, and it may ask for permission again after a restart.

## Build

Build the engine for WebAssembly and the RAW decoder first (`film-engine/README.md`, `tools/build-raw-wasm.sh`,
`tools/sync-web-vogel.py`), so that `web/public/vogel` and `web/public/raw` exist, and the video denoiser with
`tools/build-denoise-model.py`. Then:

```sh
cd studio
npm install
npm run assets   # gathers the engine, decoder, films, cameras and licenses into public/
npm test
npm run dev      # or: npm run build
npm run publish  # builds, and puts dist/ on the gh-pages branch
```
