# 管理员初始化与账号安全

## 首次初始化

首次部署只通过 Cloudflare Worker Secret `BOOTSTRAP_ADMIN_PASSWORD` 启用一个超级管理员。初始化界面仅在 D1 尚无用户且初始化锁不存在时显示。建议管理员账号使用 `admin`；初始密码由部署者安全输入，至少 12 位，并在首次登录后强制更换。仓库和 SQL 迁移不包含固定密码或预置管理员。

1. 备份并核对现有 D1 数据及迁移状态，先在测试库演练。
2. 设置至少 20 位的随机 Secret：

   ```bash
   npx wrangler secret put BOOTSTRAP_ADMIN_PASSWORD
   ```

3. 应用尚未执行且确认兼容的迁移并部署 Worker。
4. 在登录页点击「首次启用：初始化管理员」，输入 Secret、管理员账号、显示名和至少 12 位初始密码。
5. 初始化后立即删除 Secret，并在首次登录时设置新的个人密码：

   ```bash
   npx wrangler secret delete BOOTSTRAP_ADMIN_PASSWORD
   ```

## 迁移注意事项

- `0007_seed_owner_0001.sql` 和 `0008_reset_owner_0001_password.sql` 保留为空迁移，不再创建或重设共享管理员密码。
- `0009_user_last_login.sql` 为账号管理添加最后登录时间。
- 如果旧版本的 0007 / 0008 已经在生产 D1 执行，清空迁移文件不会撤销数据库的历史写入。上线前应检查账号、登录审计及迁移记录，并由受信任管理员安全轮换凭据；不要删除或重建未知归属的账号。
- 未配置真实 Cloudflare 账号、Worker Secret 和生产 D1 时，本地检查不能证明已完成生产部署或数据恢复演练。
