# 预置老板登录账号更新

## 登录账号
- 用户名：`0001`
- 临时密码：`88888888`
- 首次登录：系统强制要求立即修改密码（至少 12 位）。

## 文件
- `src/index.js`：保留现有登录、会话与权限后端。
- `public/index.html`：移除首次启用表单，保留普通登录页面。
- `migrations/0007_seed_owner_0001.sql`：在 app_users 为空时预置唯一老板账号；密码哈希与 Worker PBKDF2 参数一致。

## 安装前提
此迁移依赖 0003（app_users / app_sessions 等）、0004（app_bootstrap_lock）和 0006（app_positions / app_user_positions）已经成功应用。不要跳过或猜测迁移顺序。

## 操作
1. 将本包内文件放进 GitHub 仓库同名路径：覆盖 `src/index.js`、`public/index.html`，新增 `migrations/0007_seed_owner_0001.sql`。
2. 在 Mac Terminal 运行：
   `npx wrangler d1 migrations list restaurant-mini-erp-db --remote`
3. 先核对远端已执行迁移包含 0003、0004、0006（并确认 0005 状态与当前代码版本相符）。若未按顺序完成，请先核对现有 schema，不要直接运行迁移。
4. 确认 0007 是待执行迁移后，再执行：
   `npx wrangler d1 migrations apply restaurant-mini-erp-db --remote`
5. 部署更新后的 Worker。若 GitHub 已连接自动部署，确认最新 deployment 成功；否则用当前项目的 Wrangler 部署流程。
6. 打开网站，使用 `0001` / `88888888` 登录。登录成功后会强制要求设置至少 12 位的新密码。

## 重要
- 本包不会直接连接或修改你的 Cloudflare D1。必须由你上传、执行迁移并部署后账号才会生效。
- 不要把临时密码用于其他网站；首次登录立即更换。
- 如果数据库已有用户，本迁移不会强行覆盖或创建第二个老板账号。
