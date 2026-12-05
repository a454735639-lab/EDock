import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import tar from 'tar-stream';
import { splitImageTag } from '../shared/image';
import { outboundFetch } from './outbound';

/**
 * 应用内代理拉镜像：EDock 自己用 outboundFetch（走用户设置的代理）从 registry 取
 * manifest / config / layer blobs，组装成 OCI layout tar，再交给 docker.loadImage()
 * 灌进本地镜像库。dockerd 全程不联网，因此不需要改 dockerd 配置、系统代理或防火墙。
 *
 * 仅在「已配置代理 + 镜像源=官方源」时启用；其它情况仍走 docker.pull（加速器/直连）。
 */

const UA = 'EDock-RegistryPull/1.6';
const TIMEOUT_MS = 600_000;
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';

export interface PullProgress {
  (message: string): void;
}

interface Descriptor {
  mediaType?: string;
  digest: string;
  size?: number;
  platform?: { architecture?: string; os?: string };
}

interface Manifest {
  schemaVersion?: number;
  mediaType?: string;
  config?: Descriptor;
  layers?: Descriptor[];
  manifests?: Descriptor[];
}

export interface RegistryPullResult {
  ref: string;
  bytes: number;
  layers: number;
}

function digestOf(bytes: Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
}

function parseRef(image: string): { repository: string; tag: string } {
  const { base, tag } = splitImageTag(image);
  // 官方源 registry API 的 repository：Docker Hub 官方镜像需要 library/ 命名空间。
  const firstSlash = base.indexOf('/');
  const host = firstSlash > 0 && /[.:]/.test(base.slice(0, firstSlash)) ? base.slice(0, firstSlash) : '';
  const rest = host ? base.slice(host.length + 1) : base;
  const repository = !host && !rest.includes('/') ? `library/${rest}` : rest;
  return { repository, tag: tag || 'latest' };
}

function endpointFor(host: string): string {
  if (!host || host === 'docker.io' || host === 'registry-1.docker.io') return 'https://registry-1.docker.io/v2/';
  return `https://${host}/v2/`;
}

function parseAuthHeader(header: string | null): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^bearer\s+/i.test(header)) return null;
  const realm = /realm="([^"]+)"/i.exec(header)?.[1];
  if (!realm) return null;
  return {
    realm,
    service: /service="([^"]+)"/i.exec(header)?.[1],
    scope: /scope="([^"]+)"/i.exec(header)?.[1],
  };
}

/** 匿名 token：用 registry 返回的 realm + service + scope 原样换取 pull 权限。 */
async function fetchToken(auth: NonNullable<ReturnType<typeof parseAuthHeader>>): Promise<string | null> {
  try {
    const url = new URL(auth.realm);
    if (auth.service) url.searchParams.set('service', auth.service);
    if (auth.scope) url.searchParams.set('scope', auth.scope);
    const response = await outboundFetch(url.toString(), {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json() as { token?: string; access_token?: string };
    return payload.token ?? payload.access_token ?? null;
  } catch {
    return null;
  }
}

async function fetchJson(
  url: string,
  token: string | undefined,
): Promise<{ status: number; data?: Manifest; auth?: ReturnType<typeof parseAuthHeader> }> {
  try {
    const response = await outboundFetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: [
          'application/vnd.oci.image.index.v1+json',
          'application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.docker.distribution.manifest.v2+json',
        ].join(', '),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return { status: response.status, data: await response.json() as Manifest };
    return { status: response.status, auth: parseAuthHeader(response.headers.get('www-authenticate')) };
  } catch {
    return { status: 0 };
  }
}

/** 从 index/list 中挑当前平台；无法判断时优先 amd64，再取第一项。 */
function pickPlatform(manifest: Manifest): Descriptor | null {
  const entries = manifest.manifests ?? [];
  if (!entries.length) return null;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  const os = process.platform === 'win32' ? 'linux' : process.platform;
  return entries.find((item) => item.platform?.architecture === arch && item.platform?.os === os)
    ?? entries.find((item) => item.platform?.architecture === 'amd64' && item.platform?.os === 'linux')
    ?? entries[0];
}

function streamToNode(stream: unknown): Readable {
  if (stream instanceof Readable) return stream;
  if (stream && typeof (stream as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]);
  }
  return Readable.from([]);
}

/**
 * 经代理把镜像拉到本地 Docker 镜像库。失败时抛错，由调用方回退到常规 docker.pull。
 */
export async function pullImageViaProxy(
  imageRef: string,
  loadImage: (file: Readable) => Promise<unknown>,
  progress?: PullProgress,
  endpointOverride?: string,
): Promise<RegistryPullResult> {
  const { repository, tag } = parseRef(imageRef);
  const firstSlash = imageRef.indexOf('/');
  const host = firstSlash > 0 && /[.:]/.test(imageRef.slice(0, firstSlash)) ? imageRef.slice(0, firstSlash) : '';
  const endpoint = endpointOverride ?? endpointFor(host);
  progress?.(`经代理拉取 ${imageRef}（registry: ${endpoint}）`);

  let token: string | undefined;
  let first = await fetchJson(`${endpoint}${repository}/manifests/${tag}`, undefined);
  if (first.status === 401 && first.auth) {
    token = (await fetchToken(first.auth)) ?? undefined;
    if (token) first = await fetchJson(`${endpoint}${repository}/manifests/${tag}`, token);
  }
  if (!first.data) {
    throw new Error(`读取 manifest 失败：HTTP ${first.status || '网络错误'}`);
  }
  let manifest = first.data;

  // 多架构 index/list：下钻到当前平台的单平台 manifest。
  if (manifest.manifests?.length) {
    const picked = pickPlatform(manifest);
    if (!picked?.digest) throw new Error('镜像 index 中没有可用的平台清单');
    const nested = await fetchJson(`${endpoint}${repository}/manifests/${picked.digest}`, token);
    if (!nested.data) throw new Error(`读取平台 manifest 失败：HTTP ${nested.status || '网络错误'}`);
    manifest = nested.data;
  }
  const config = manifest.config;
  const layers = manifest.layers;
  if (!config?.digest || !layers?.length) throw new Error('manifest 缺少 config 或 layers');

  progress?.(`下载镜像配置与 ${layers.length} 个层`);
  const pack = tar.pack();
  // 必须先启动消费端：tar-stream 的 pack 是可读流，layer 往往数 MB，
  // 若等全部写完再交给 docker load，缓冲区满会触发背压导致永久挂起。
  let loadFailure: unknown;
  const loadPromise = Promise.resolve(loadImage(pack)).catch((error: unknown) => {
    loadFailure = error;
    pack.destroy();
    throw error;
  });
  void loadPromise.catch(() => undefined);
  let bytes = 0;
  const addBlob = (name: string, digest: string): Promise<void> => new Promise((resolve, reject) => {
    void (async () => {
      try {
        const response = await outboundFetch(`${endpoint}${repository}/blobs/${digest}`, {
          headers: { 'User-Agent': UA, Accept: 'application/octet-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`blob ${digest.slice(0, 19)} HTTP ${response.status}`);
        const sizeHeader = response.headers.get('content-length');
        const size = sizeHeader ? Number(sizeHeader) : 0;
        if (!Number.isFinite(size) || size <= 0) throw new Error(`blob ${digest.slice(0, 19)} 缺少 Content-Length，无法流式归档`);
        const sink = pack.entry({ name, size });
        const source = streamToNode(response.body);
        await new Promise<void>((ok, fail) => {
          let settled = false;
          const done = (error?: Error) => {
            if (settled) return;
            settled = true;
            if (error) fail(error);
            else ok();
          };
          source.on('error', done);
          sink.on('error', done);
          source.on('end', () => done());
          source.pipe(sink);
        });
        resolve();
      } catch (error) {
        reject(error);
      }
    })();
  });

  const blobName = (digest: string) => `blobs/sha256/${digest.replace(/^sha256:/, '')}`;
  const configName = blobName(config.digest);
  await addBlob(configName, config.digest);

  const layerNames: string[] = [];
  for (let index = 0; index < layers.length; index += 1) {
    const layer = layers[index];
    if (!layer.digest) throw new Error(`第 ${index + 1} 层缺少 digest`);
    const layerName = blobName(layer.digest);
    await addBlob(layerName, layer.digest);
    layerNames.push(layerName);
    bytes += layer.size ?? 0;
    if ((index + 1) % 5 === 0 || index === layers.length - 1) {
      progress?.(`已下载 ${index + 1}/${layers.length} 层`);
    }
  }

  // 重新序列化 manifest：digest 必须与实际写入 blob 的字节一致。
  const normalizedManifest: Manifest = { ...manifest, mediaType: OCI_MANIFEST, schemaVersion: 2 };
  const manifestBytes = Buffer.from(JSON.stringify(normalizedManifest));
  const manifestDigest = digestOf(manifestBytes);
  pack.entry({ name: blobName(manifestDigest) }, manifestBytes);

  // Docker 27 的 tarexport loader 实际先读传统 manifest.json + repositories，
  // 再从 index.json 取 OCI 元数据；三者都写才能同时兼容新旧 Docker。
  const legacyManifest = Buffer.from(JSON.stringify([{
    Config: configName,
    RepoTags: [imageRef],
    Layers: layerNames,
  }]));
  pack.entry({ name: 'manifest.json' }, legacyManifest);

  const repoSlash = imageRef.lastIndexOf('/');
  const colon = imageRef.lastIndexOf(':');
  const repoName = colon > repoSlash ? imageRef.slice(0, colon) : imageRef;
  const repositories = Buffer.from(JSON.stringify({ [repoName]: { [tag]: manifestDigest } }));
  pack.entry({ name: 'repositories' }, repositories);

  pack.entry({ name: 'oci-layout' }, Buffer.from(JSON.stringify({ imageLayoutVersion: '1.0.0' })));
  const indexBytes = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{
      mediaType: OCI_MANIFEST,
      digest: manifestDigest,
      size: manifestBytes.length,
      annotations: {
        'io.containerd.image.name': imageRef,
        'org.opencontainers.image.ref.name': tag,
      },
    }],
  }));
  pack.entry({ name: 'index.json' }, indexBytes);
  pack.finalize();

  progress?.('导入本地镜像库');
  await loadPromise;
  if (loadFailure) throw loadFailure;
  return { ref: imageRef, bytes, layers: layers.length };
}
