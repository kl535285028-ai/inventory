# 老板账号、员工账号与职位权限部署说明

## 本次改动

- 首次初始化只创建一个最高权限老板账号（Owner）。老板账号必须通过网页的「首次启用」流程创建，不在 SQL 中写入明文密码。
- 数据库以唯一索引和触发器限制只能存在一个 `role='owner'` 的账号，并禁止员工通过 API 或数据库普通更新被提升为老板。
- 老板登录后，可在「员工权限」后台新增普通员工账号、停用账号、修改职位及重设密码。
- 老板可建立自定义职位，并为职位勾选功能权限；内置「店长」「收银」是可修改的初始模板。
- 权限由 Worker API 服务端逐项检查；仅隐藏前端菜单不构成安全保护。
- 账号密码以 PBKDF2-SHA256（210,000 次迭代）加随机盐保存，Session cookie 使用 HttpOnly。
- 账号管理显示最后登录时间；登录成功、失败、登出和初始化事件写入审计日志。
- 包含采购成本或库存估值的 CSV 导出，以及收货来源退货明细，均按采购成本权限保护。

## 文件覆盖清单

将本升级包中的文件覆盖/新增到 GitHub `inventory` 项目的相同相对路径：

- 覆盖 `src/index.js`
- 覆盖 `src/production.js`
- 覆盖 `public/index.html`
- 新增 `migrations/0006_custom_positions_permissions.sql` 与 `migrations/0009_user_last_login.sql`
- 覆盖 `tests/commercial-smoke.mjs`（如仓库中已有该测试文件）
- 可选更新根目录的中文说明文档

**不要使用本包的 `wrangler.toml` 覆盖现有配置。** 本升级包不包含 `wrangler.toml`，请保留线上 Worker `inventory` 的真实名称、D1 UUID、DB/ASSETS binding 和其他配置。

## 部署前检查（必须按顺序）

1. 先备份远端 D1：

   ```bash
   npx wrangler d1 export restaurant-mini-erp-db --remote --output=./backup-before-rbac.sql
   ```

2. 查询远端迁移状态：

   ```bash
   npx wrangler d1 migrations list restaurant-mini-erp-db --remote
   ```

3. `0006_custom_positions_permissions.sql` 依赖 `0003_commercial_inventory.sql` 创建的 `app_users`，也依赖 `0004_bootstrap_guard.sql` 的初始化锁及 `0005_ledger_integrity.sql` 中的公共防护表。因此，**不能只凭文件在 GitHub 就直接执行 0006**。必须核对远端已应用迁移、实际表结构与迁移文件内容。只运行尚未执行且经核对兼容的迁移；不要重复应用已执行版本。
4. 如果 `app_users` 已有多个 `role='owner'` 记录，0006 的唯一索引会故意失败，停止迁移并先人工核实；不会自动删除任何老板账号。
5. 更新 Worker 代码并应用已核对的迁移后，在 Cloudflare Production 环境设置 Secret：

   - Key：`BOOTSTRAP_ADMIN_PASSWORD`
   - 类型：Secret
   - Value：自设随机字符串，至少 20 个字符

6. 打开系统网页的「首次启用：初始化管理员」，将 Secret 的 **Value**（不是 Key 名称）填入一次性初始化密钥，另设老板登录账号（建议 `admin`）、显示名称和至少 12 位随机初始密码。系统不会使用或写入固定默认密码。
7. 首次初始化成功后，立即在 Cloudflare 删除 `BOOTSTRAP_ADMIN_PASSWORD` Secret。老板首次登录后按要求修改密码。
8. 进入「员工权限」：先调整店长、收银的模板权限；再按需要建立其他职位和账号。员工第一次登录必须修改初始密码。

## 重要说明

- 本升级包只包含代码与迁移候选文件；没有连接或写入用户的 Cloudflare 线上 D1，也没有替用户实际创建老板账号。
- 需要将文件上传到 GitHub 并部署 Worker，再在网页完成一次性初始化，老板账号才会写入真实数据库。
- 旧版 `0007` / `0008` 若已应用，可能已创建或重设公开默认凭据；当前空迁移不会撤销历史写入。必须先检查迁移状态和登录审计，再由受信任管理员安全轮换凭据。
- 本地检查和 SQLite 测试通过，不等于真实 D1 已迁移或正式生产验收。部署前必须备份并核对迁移状态。
