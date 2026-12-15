// 全量测试统一的基础环境：业务模块会在 import 阶段读取 config，
// 因此必须在任何测试模块加载前给齐必填项。各测试文件可再覆盖自己的值。
process.env.EDOCK_PASSWORD ||= 'edock-test-password-123';
process.env.EDOCK_SESSION_SECRET ||= 'edock-test-session-secret-123';
process.env.EDOCK_DATA_DIR ||= require('node:os').tmpdir() + '/edock-tests-shared';
process.env.EDOCK_HOST_DATA_ROOT ||= '/srv/docker';
