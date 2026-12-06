import assert from "node:assert/strict";
import test from "node:test";

type Blobbed = [Blob, unknown];
const { KF8 } = await import("../public/foliate-js/mobi.js") as {
  KF8: { prototype: { loadResourceBlob(this: unknown, uri: string): Promise<Blobbed> } };
};

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg>';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);

// What `loadResourceBlob` uses of a KF8 book, without a real file.
const book = () => ({
  loadFlow: async () => new TextEncoder().encode(SVG),
  mobi: {
    decode: (raw: Uint8Array) => new TextDecoder().decode(raw),
    loadResource: async () => JPEG,
  },
  replaceResources: async (text: string) => text,
  transformTarget: new EventTarget(),
  // An SVG without <image> is not inlined; it stays a Blob URL.
  parser: { parseFromString: () => ({ getElementsByTagNameNS: () => [], documentElement: {} }) },
});

// 2026-12-05: in an AZW3 read without conversion, the title page and the
// imprint logo (SVG) showed as broken images. Their Blob was made with
// `{ newType }` instead of `{ type: newType }`, so it had no MIME type, and a
// browser never sniffs an SVG.
test("a KF8 resource keeps its declared MIME type", async () => {
  const [svg, inline] = await KF8.prototype.loadResourceBlob.call(book(), "kindle:flow:0003?mime=image/svg+xml");
  assert.equal(svg.type, "image/svg+xml");
  assert.equal(inline, null, "an SVG without <image> stays a Blob URL");
  assert.equal(await svg.text(), SVG);

  const [jpeg] = await KF8.prototype.loadResourceBlob.call(book(), "kindle:embed:0001?mime=image/jpeg");
  assert.equal(jpeg.type, "image/jpeg");
});
