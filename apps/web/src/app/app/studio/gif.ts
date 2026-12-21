type Animation = { until: number; bitmap: ImageBitmap }[];
const cache = new WeakMap<File, Promise<Animation>>();
const frames = new WeakMap<File, Animation>();
export function loadGif(file: File) {
  if (file.type !== "image/gif") return;
  let job = cache.get(file);
  if (!job) {
    job = decode(file);
    cache.set(file, job);
  }
  return job;
}
async function decode(file: File) {
  if (typeof ImageDecoder === "undefined") throw Error("GIF animation requires ImageDecoder. Try Chrome or Edge.");
  const decoder = new ImageDecoder({ type: file.type, data: await file.arrayBuffer() });
  const list: Animation = [];
  try {
    await decoder.tracks.ready;
    const count = decoder.tracks.selectedTrack?.frameCount ?? 0;
    if (!count) throw Error("No GIF frames.");
    let until = 0;
    for (let i = 0; i < count; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      try {
        if (image.displayWidth * image.displayHeight * count > 32000000 || count > 1000)
          throw Error("Use a shorter or smaller GIF (32 million total pixels maximum).");
        until += Math.max(0.02, (image.duration || 100000) / 1000000);
        list.push({ until, bitmap: await createImageBitmap(image) });
      } finally {
        image.close();
      }
    }
    frames.set(file, list);
    return list;
  } catch (e) {
    for (const f of list) f.bitmap.close();
    throw e;
  } finally {
    decoder.close();
  }
}
export function gifFrame(file: File, t: number) {
  const list = frames.get(file);
  if (!list?.length) return;
  const local = t % list[list.length - 1].until;
  return list.find((f) => local < f.until)?.bitmap;
}
