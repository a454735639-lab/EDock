import assert from 'node:assert/strict';
import test from 'node:test';
import { knownDeployFor, knownDeployByName, unsupportedDeployFor } from '../shared/known-deploys';
import { sanitizeTemplate } from '../server/template';
import { APP_CATALOG } from '../shared/catalog';

process.env.EDOCK_DATA_DIR = process.env.EDOCK_DATA_DIR || '/tmp/edock-known-deploys-test';

test('官方部署事实按镜像名/加速前缀匹配，纠正热门应用端口', () => {
  const dockhand = knownDeployFor('fnsys/dockhand:latest')!;
  assert.equal(dockhand.webPort, 3000);
  assert.equal(dockhand.dockerSocket, true);
  // known 应用自带一句话简介，AI 不可用时也不会出现“自定义容器应用”占位文案。
  assert.equal(dockhand.tagline, '轻量 Docker 容器管理面板');
  const note = knownDeployFor('ghcr.io/gamosoft/notediscovery:latest')!;
  assert.equal(note.probePath, '/');
  assert.equal(note.dockerSocket, undefined);
  assert.equal(note.tagline, '纯 Markdown 自托管知识库');
});

test('项目名也能命中官方部署事实', () => {
  assert.equal(knownDeployByName('dockhand')?.image, 'fnsys/dockhand');
  assert.equal(knownDeployByName('notediscovery')?.image, 'ghcr.io/gamosoft/notediscovery');
});

test('1Panel 内置默认仍为实测过的 moelin/1panel v1 LTS（bridge 10086）', () => {
  const one = knownDeployFor('moelin/1panel:latest')!;
  assert.equal(one.image, 'moelin/1panel:v1.10.29-lts');
  assert.equal(one.webPort, 10086);
  assert.equal(one.hostPort, 10086);
  assert.equal(one.dockerSocket, true);
  assert.equal(one.probePath, '/entrance');
  assert.equal(one.volumes[0].mount, '/opt');
  assert.ok(one.notes?.includes('moelin/1panel'));
  assert.equal(knownDeployByName('1panel')?.image, 'moelin/1panel:v1.10.29-lts');
  // 第三方镜像方案落地后，1Panel 不再进入不支持清单。
  assert.equal(unsupportedDeployFor('1panel'), undefined);
});

test('sanitize 默认清除 AI/用户自报 dockerSocket，仅在显式放行时保留', () => {
  const base = {
    id: 'portainer-like',
    name: 'Portainer-like',
    image: 'portainer/portainer-ce:2.33.0',
    ports: [{ host: 24000, container: 9000 }],
    webPort: 9000,
    dockerSocket: true,
  };
  const blocked = sanitizeTemplate(base, 'ai');
  assert.equal(blocked.dockerSocket, undefined);
  const allowed = sanitizeTemplate(base, 'ai', { allowDockerSocket: true });
  assert.equal(allowed.dockerSocket, true);
});

test('图标 slug 用连字符分隔而非删字符，能命中 homarr 原生图标', () => {
  const app = APP_CATALOG.find((item) => item.id === 'nginx-proxy-manager')!;
  const sanitized = sanitizeTemplate({ ...app, icon: 'Nginx Proxy Manager' }, 'custom');
  assert.equal(sanitized.icon, 'nginx-proxy-manager');
  assert.equal(sanitizeTemplate({ ...app, icon: 'Note Discovery' }, 'ai').icon, 'note-discovery');
});

test('r108：部署事实库新增 Portainer，且按名称可命中（namespaced 查询断网兜底依赖它）', () => {
  assert.equal(knownDeployByName('portainer')?.image, 'portainer/portainer-ce');
  assert.equal(knownDeployByName('portainer')?.webPort, 9000);
  assert.equal(knownDeployByName('portainer')?.dockerSocket, true);
});
