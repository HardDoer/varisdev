/* global FileReader */

export const maxPromptImageBytes = 50 * 1024 * 1024;
const imageType = /^image\/(?:png|jpe?g|gif|webp|avif|svg\+xml|tiff|bmp)$/i;

/** @param {unknown} input */
export function promptImages(input) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input))
    throw new Error('Image attachments must be an array.');
  let bytes = 0;
  const images = input.map(image => {
    if (
      !image ||
      image.type !== 'image' ||
      typeof image.mimeType !== 'string' ||
      !imageType.test(image.mimeType)
    )
      throw new Error('Image attachment has an unsupported media type.');
    const data = image.data;
    if (
      typeof data !== 'string' ||
      !data ||
      data.length > Math.ceil(maxPromptImageBytes / 3) * 4
    )
      throw new Error('Image attachment exceeds 50 MiB or is empty.');
    if (data.length % 4 !== 0 || !/^[a-z\d+/]*={0,2}$/i.test(data))
      throw new Error('Image attachment contains invalid base64 data.');
    bytes +=
      (data.length / 4) * 3 -
      (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (bytes > maxPromptImageBytes)
      throw new Error('Image attachments exceed 50 MiB.');
    return {
      type: /** @type {const} */ ('image'),
      data,
      mimeType: image.mimeType,
    };
  });
  return images.length ? images : undefined;
}

/** @param {File[]} files */
export async function readPromptImages(files) {
  if (files.some(file => !file.size || file.size > maxPromptImageBytes))
    throw new Error('Image attachment exceeds 50 MiB or is empty.');
  if (files.reduce((total, file) => total + file.size, 0) > maxPromptImageBytes)
    throw new Error('Image attachments exceed 50 MiB.');
  const images = [];
  for (const file of files) {
    if (!imageType.test(file.type))
      throw new Error('Image attachment has an unsupported media type.');
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
      reader.onerror = reader.onabort = () =>
        reject(
          new Error('Image attachment could not be read. Paste it again.'),
        );
      reader.readAsDataURL(file);
    });
    images.push({type: 'image', mimeType: file.type, data});
  }
  return promptImages(images) || [];
}
