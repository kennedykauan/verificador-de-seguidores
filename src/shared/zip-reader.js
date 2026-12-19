const EOCD_SIGNATURE = 0x06054b50;
const CEN_SIGNATURE = 0x02014b50;
const LOC_SIGNATURE = 0x04034b50;

function concatChunks(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream não está disponível neste ambiente.');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressedBytes).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  await writePromise;
  return concatChunks(chunks);
}

/**
 * Reads entries from a standard ZIP ArrayBuffer using native DecompressionStream('deflate-raw').
 * Supports stored (0) and deflate (8) entries.
 * @param {ArrayBuffer|Uint8Array} input
 * @returns {Array<{name: string, compressionMethod: number, compressedSize: number, uncompressedSize: number, getBytes: () => Promise<Uint8Array>, getText: () => Promise<string>}>}
 */
export function readZipEntries(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length < 22) {
    throw new Error('Arquivo ZIP inválido ou truncado.');
  }

  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error('Cabeçalho ZIP (EOCD) não encontrado. Verifique se o arquivo é um .zip válido.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (centralDirOffset >= bytes.length) {
    throw new Error('Diretório central do ZIP fora dos limites do arquivo.');
  }

  const decoder = new TextDecoder('utf-8');
  const entries = [];
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== CEN_SIGNATURE) {
      break;
    }

    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraFieldLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + fileNameLength);
    const name = decoder.decode(nameBytes);

    cursor += 46 + fileNameLength + extraFieldLength + commentLength;

    if (name.endsWith('/')) {
      continue;
    }

    const getBytes = async () => {
      if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== LOC_SIGNATURE) {
        throw new Error(`Cabeçalho local inválido para "${name}".`);
      }
      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > bytes.length) {
        throw new Error(`Dados comprimidos truncados para "${name}".`);
      }
      const slice = bytes.subarray(dataStart, dataEnd);
      if (compressionMethod === 0) {
        return new Uint8Array(slice);
      }
      if (compressionMethod === 8) {
        return inflateRawBytes(slice);
      }
      throw new Error(`Método de compressão ZIP (${compressionMethod}) não suportado em "${name}".`);
    };

    const getText = async () => {
      const raw = await getBytes();
      return decoder.decode(raw);
    };

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      getBytes,
      getText
    });
  }

  return entries;
}
