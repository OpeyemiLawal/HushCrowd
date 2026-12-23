# HushCrowd

Chrome extension that removes crowd noise from YouTube concert videos, so you hear the artist and the band. Everything runs on your own computer. No audio is uploaded.

## Install

1. Download this repository and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose this folder.
4. Refresh YouTube, play a concert, and switch HushCrowd on from its icon.

Needs Chrome 137 or newer. The AI also needs a graphics chip that supports WebGPU. Without one, HushCrowd uses a simpler built-in filter.

## How it works

1. YouTube loads sound several seconds before it plays. HushCrowd listens to that sound ahead of time.
2. An AI model separates the crowd from the music on your graphics chip.
3. The clean version plays in place of the original, in sync with the picture.

For the first few seconds, and after you skip, the simpler filter fills in until the AI result is ready.

## Limits

- Fans singing along, laughter and single loud screams can still come through.
- The AI works at Normal playback speed only.

## Credits

- Crowd removal model: **UVR-MDX-NET Crowd HQ 1**, from [Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui) and its community. The model keeps its own authors' terms, which are separate from this code.
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) by Microsoft, MIT License.
