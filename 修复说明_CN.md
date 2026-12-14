# 餐厅 ERP 登录修复包

## 这次修复的内容

- 恢复账号密码登录页；没有自助注册入口。
- 恢复后端 Session 验证；未登录的用户不能调用库存、采购、销售或财务 API。
- 老板账号为唯一最高权限账号；老板可在「员工权限」中创建普通员工、设置职位并逐项分配权限。
- 店长、收银及自定义职位均由服务端 API 检查权限，不只是隐藏网页按钮。
- 新增 `0008_reset_owner_0001_password.sql`，将唯一老板账号设置为指定的初始登录凭据；密码只以 PBKDF2-SHA256 哈希保存，不在 SQL 中保存明文。
- 首次成功登录会要求老板立即设置一个新的至少 12 位密码。

## GitHub 文件操作

1. 用 `public/index.html` 替换仓库中的同路径文件。
2. 用 `src/index.js` 替换仓库中的同路径文件。
3. 将 `migrations/0008_reset_owner_0001_password.sql` 新增到仓库同路径。
4. 保留现有 `src/production.js`，不要覆盖或删除它；`src/index.js` 会继续引用它。
5. 不要用任何新文件覆盖现有 `wrangler.toml`，保留线上 Worker 名称、D1 UUID、`DB` 与 `ASSETS` 绑定。
6. Commit changes，确认 Cloudflare 最新 Worker 部署成功。

## D1 数据库注意事项

你看到的“数据库尚未完成对应升级，或线上结构与项目不一致”不是登录框本身造成的，而是线上 D1 的表/字段与当前后端代码不一致。

`0008` 依赖前面的认证和权限表已经存在：

- `0003_commercial_inventory.sql`
- `0004_bootstrap_guard.sql`
- `0005_ledger_integrity.sql`
- `0006_custom_positions_permissions.sql`
- `0007_seed_owner_0001.sql`

不能只因这些 SQL 文件存在于 GitHub，就认定它们已经在远端 D1 执行。先备份 D1，再核对线上 migration 状态。只应用尚未执行的迁移，绝不能重复跑已执行的旧迁移。

在 Cloudflare Dashboard 的 D1 数据库 Console 中，先只运行以下只读查询，并保存结果：

```sql
SELECT * FROM d1_migrations;
```

```sql
SELECT name
FROM sqlite_master
WHERE type = 'table'
  AND name IN (
    'app_users', 'app_sessions', 'app_bootstrap_lock',
    'app_positions', 'app_permissions', 'app_user_positions',
    'daily_sales_batches', 'purchase_receipts', 'ap_entries'
  )
ORDER BY name;
```

```sql
SELECT id, username, role, is_active, must_change_password
FROM app_users;
```

如果第一条或第三条报 `no such table`，请停止，不要继续执行 SQL；先把错误截图发给开发人员核对。

**不要直接在 D1 Console 重跑全部迁移。** D1 的迁移记录由 Wrangler 维护；正常方式是先查看 `wrangler d1 migrations list ... --remote`，再只应用待执行迁移。Cloudflare 官方说明，应用迁移时会按顺序处理未应用的 SQL，并将已应用的迁移记录在 `d1_migrations` 表中。

## 登录与权限

- 老板登录名：`0001`
- 初始密码：请使用本次对话中约定的密码
- 首次登录后：必须设置新的至少 12 位密码
- 没有注册按钮；普通员工账号只能由老板在「员工权限」页面创建
- 老板不能被普通员工账号流程降级或删除；员工权限由老板调整

本修复包只包含需要替换/新增的文件，不包含 `wrangler.toml`，也不会删除、重建或清空 D1 数据。
