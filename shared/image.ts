/** 判断镜像名是否已经包含 registry 主机。 */
export function hasRegistry(image: string): boolean {
  const slash = image.indexOf('/');
  // 没有路径分隔符时是 Docker Hub 官方镜像（如 alpine:3.20、postgres:16），
  // 第一段即使含冒号也只是 tag，不是 registry 的端口。
  if (slash < 0) return false;
  const first = image.slice(0, slash);
  return first.includes('.') || first.includes(':') || first === 'localhost';
}

/**
 * 只在应用级拉取时重写 Docker Hub 镜像地址。
 * ghcr.io 等第三方 registry 保持原样，避免加速前缀造成 404。
 */
export function resolveImage(image: string, mirror: string): string {
  const normalized = mirror.trim().replace(/\/+$/, '');
  if (!normalized || hasRegistry(image)) return image;
  // Docker Hub 官方镜像（如 alpine:3.20）在镜像站上需要显式 library/ 命名空间，
  // 多数镜像站不会自动补全，缺失会返回 404 或回退到被墙的官方源。
  const hubImage = image.includes('/') ? image : `library/${image}`;
  return `${normalized}/${hubImage}`;
}

/** 拆分镜像引用为仓库名与标签；未指定标签时返回 latest。 */
export function splitImageTag(image: string): { base: string; tag: string; digest?: string } {
  const at = image.lastIndexOf('@');
  if (at > 0) return { base: image.slice(0, at), tag: 'latest', digest: image.slice(at + 1) };
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon > slash) return { base: image.slice(0, colon), tag: image.slice(colon + 1) };
  return { base: image, tag: 'latest' };
}

/**
 * 镜像族名：去掉 registry 主机、tag 与 digest，用于识别"同款应用"。
 * nginx:1.25、docker.io/library/nginx:latest、library/nginx 视为同一族；返回小写。
 */
export function imageBaseName(image: string): string {
  const { base } = splitImageTag(image);
  const parts = base.split('/').filter(Boolean);
  const stripped = hasRegistry(parts.join('/')) ? parts.slice(1).join('/') : parts.join('/');
  const withoutLibrary = stripped.startsWith('library/') ? stripped.slice('library/'.length) : stripped;
  return withoutLibrary.toLowerCase();
}

/** 给没有显式标签的镜像补上 :latest，详情页展示与安装统一走这里。 */
export function withDefaultTag(image: string): string {
  const { base, tag, digest } = splitImageTag(image);
  return digest ? `${base}@${digest}` : `${base}:${tag}`;
}

/** 用户修改后的标签拼回完整镜像引用。 */
export function applyImageTag(image: string, tag: string): string {
  const clean = tag.trim();
  if (!clean) return withDefaultTag(image);
  if (clean.startsWith('sha256:')) return `${splitImageTag(image).base}@${clean}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clean)) throw new Error('镜像版本只能包含字母、数字、点、下划线和连字符');
  return `${splitImageTag(image).base}:${clean}`;
}
