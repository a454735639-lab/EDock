import assert from 'node:assert/strict';
import test from 'node:test';
import { imageBaseName } from '../shared/image';
import { appImageFamilies, selectDuplicateContainers } from '../server/duplicates';
import { shiftConflictingPorts, type PortUse } from '../server/ports';

test('镜像族识别：registry/tag/library 前缀归一', () => {
  assert.equal(imageBaseName('nginx:1.25'), 'nginx');
  assert.equal(imageBaseName('nginx'), 'nginx');
  assert.equal(imageBaseName('library/nginx:latest'), 'nginx');
  assert.equal(imageBaseName('docker.io/library/nginx:1.25'), 'nginx');
  assert.equal(imageBaseName('linuxserver/qbittorrent:4.6.0'), 'linuxserver/qbittorrent');
  assert.equal(imageBaseName('docker.1ms.run/linuxserver/qbittorrent:latest'), 'linuxserver/qbittorrent');
  assert.equal(imageBaseName('ghcr.io/surrealdb/surrealdb@sha256:abcd'), 'surrealdb/surrealdb');
});

test('同款检测：筛出无主同款，排除 EDock 管理/别名/已绑定容器', () => {
  const app = {
    id: 'qbittorrent',
    image: 'linuxserver/qbittorrent:4.6.0',
    aliases: ['qbittorrent-alias'],
  };
  const containers = [
    // EDock 自己装的：带标签 + 前缀名 → 排除
    { Names: ['/edock-qbittorrent'], State: 'running', Image: 'linuxserver/qbittorrent:4.6.0', Labels: { 'edock.app': 'qbittorrent' }, Ports: [] },
    // 用户手动装的旧副本 → 命中
    { Names: ['/my-old-qbittorrent'], State: 'running', Image: 'docker.io/library/linuxserver/qbittorrent:latest', Labels: {}, Ports: [{ PublicPort: 8080, PrivatePort: 8080, Type: 'tcp' }] },
    // 别名匹配本应用 → 排除
    { Names: ['/other-name', '/qbittorrent-alias'], State: 'exited', Image: 'linuxserver/qbittorrent:4.6.0', Labels: {}, Ports: [] },
    // 已被其它应用登记绑定 → 排除
    { Names: ['/claimed-copy'], State: 'running', Image: 'linuxserver/qbittorrent:4.6.0', Labels: {}, Ports: [] },
    // 镜像不同族 → 排除
    { Names: ['/jellyfin'], State: 'running', Image: 'jellyfin/jellyfin:10', Labels: {}, Ports: [] },
  ];
  const duplicates = selectDuplicateContainers(app, containers, {
    containerPrefix: 'edock-',
    claimed: new Set(['claimed-copy']),
  });
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].name, 'my-old-qbittorrent');
  assert.equal(duplicates[0].state, 'running');
  assert.deepEqual(duplicates[0].ports, ['8080:8080/tcp']);
});

test('同款检测：镜像别名识别（本应用别名不算外部同款）', () => {
  const app = { id: 'foo', image: 'nginx:1.25', aliases: ['web-proxy'] };
  const containers = [{ Names: ['/web-proxy'], State: 'running', Image: 'nginx:1.25', Labels: {}, Ports: [] }];
  assert.deepEqual(selectDuplicateContainers(app, containers, { containerPrefix: 'edock-', claimed: new Set() }), []);
});

test('同款检测：多容器项目按服务镜像匹配', () => {
  const app = {
    id: 'notebook',
    image: 'alpine:3.20',
    stack: {
      services: [
        { id: 'ui', image: 'jupyter/datascience-notebook:latest', ports: [], volumes: [], name: 'UI' },
        { id: 'api', image: 'opennotebook/api:1.0', ports: [], volumes: [], name: 'API' },
      ],
    },
  } as never;
  const families = appImageFamilies(app);
  assert.ok(families.includes('jupyter/datascience-notebook'));
  assert.ok(families.includes('opennotebook/api'));
  const containers = [{ Names: ['/old-api'], State: 'exited', Image: 'opennotebook/api:0.9', Labels: {}, Ports: [] }];
  const duplicates = selectDuplicateContainers(app, containers, { containerPrefix: 'edock-', claimed: new Set() });
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].name, 'old-api');
});

test('共存模式：冲突端口就近顺延到空闲端口', () => {
  const mappings = [{ host: 8080, container: 8080 }, { host: 9090, container: 9090 }];
  const used: PortUse[] = [{ port: 8080, protocol: 'tcp', container: 'old-a', source: 'container' }];
  const shifted = shiftConflictingPorts(mappings, [8080, 9090], used);
  assert.deepEqual(shifted, [8081, 9090]);
});

test('共存模式：保留段端口冲突时抬到高位段', () => {
  const mappings = [{ host: 80, container: 80 }];
  const used: PortUse[] = [{ port: 80, protocol: 'tcp', container: 'nginx', source: 'container' }];
  assert.deepEqual(shiftConflictingPorts(mappings, [80], used), [1024]);
});

test('共存模式：连续占用逐个顺延且不与同批安装冲突', () => {
  const mappings = [{ host: 8080, container: 80 }, { host: 8081, container: 81 }];
  const used: PortUse[] = [
    { port: 8080, protocol: 'tcp', container: 'x', source: 'container' },
    { port: 8081, protocol: 'tcp', container: 'y', source: 'container' },
  ];
  const shifted = shiftConflictingPorts(mappings, [8080, 8081], used);
  assert.deepEqual(shifted, [8082, 8083]);
});

test('共存模式：TCP/UDP 同数字互不干扰', () => {
  const mappings = [
    { host: 6881, container: 6881, protocol: 'tcp' as const },
    { host: 6881, container: 6881, protocol: 'udp' as const },
  ];
  const used: PortUse[] = [{ port: 6881, protocol: 'tcp', container: 'bt', source: 'container' }];
  const shifted = shiftConflictingPorts(mappings, [6881, 6881], used);
  // TCP 顺延，UDP 保持原端口
  assert.equal(shifted[0] !== 6881, true);
  assert.equal(shifted[1], 6881);
});

test('共存模式：空闲端口原样保留', () => {
  const mappings = [{ host: 3000, container: 3000 }];
  assert.deepEqual(shiftConflictingPorts(mappings, [3000], []), [3000]);
});
