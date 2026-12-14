# Restaurant Mini ERP — Cloudflare Workers + D1

独立部署的餐厅内部轻量 ERP MVP。项目与现有 POS 分开运行，预留 `/api/sales/import` 等接口供未来 POS 对接。

## 当前包含

- 手机 / 平板 / 电脑响应式中文后台
- 仓库总览：货品数量、低库存、待处理采购、库存估值、今日采购与支出
- 货品主档：SKU、分类、基本单位、采购单位换算、最低/安全/目标库存、默认供应商、成本、库位、保质期
- 供应商管理
- 多仓库数据结构（初始建立 Main Store）
- 库存流水：期初、采购收货、领料、损耗、盘点调整、退货；出库会检查可用库存
- 每日补货建议：`max(0, target_stock - current_stock - outstanding_order_qty)`
- 采购单建立、采购单明细及部分 / 全部收货
- 收货时自动增加库存、写库存流水、更新最近采购成本
- 库存盘点：创建盘点单、记录账面量和实盘量、确认过账后写调整流水
- 菜品配方基础版（当前 UI 每个菜品先录入一项原材料；API 数据结构支持多项）
- POS 订单导入 API：按配方扣料、外部订单编号防重复
- 支出记录、账户及账户收支流水
- 报表汇总、操作日志、货品及补货 CSV 导出

## 技术结构

- `public/index.html`：HTML + CSS + Vanilla JavaScript 前端
- `src/index.js`：Cloudflare Worker API / 业务逻辑
- `migrations/`：D1 数据库迁移
- Cloudflare D1：共享云端业务数据
- Cloudflare Workers Static Assets：同一 Worker 托管前端

D1 是团队共同使用的正式数据源。浏览器本地存储不作为库存账本，避免不同员工设备出现多份互不一致的库存。

## 部署（Mac）

需要安装 Node.js LTS。打开 Terminal：

```bash
cd restaurant-inventory-cloudflare
npm install
npx wrangler login
```

创建独立数据库：

```bash
npx wrangler d1 create restaurant-mini-erp-db
```

把命令返回的 `database_id` 复制到 `wrangler.toml`，替换：

```toml
database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"
```

先在本机建立测试数据库并启动：

```bash
npm run db:migrate:local
npm run dev
```

本地访问 Wrangler 显示的网址，确认页面可以打开后，部署正式数据库：

```bash
npm run db:migrate:remote
npm run deploy
```

Wrangler 会显示线上 Worker URL。团队使用该 URL，或在 Cloudflare 配置自有子域名。

## 上线前必须完成的安全配置

**不要把目前 API 裸露在公网直接给员工使用。** 当前 MVP 尚未内置完整登录、角色权限和逐条授权。正式给团队使用前：

1. 在 Cloudflare Zero Trust 中建立 Cloudflare Access 应用，保护整个 Worker 域名（包括 `/api/*`）。
2. 只允许指定员工邮箱或组织身份进入；不要使用公开访问策略。
3. 建立定期 D1 备份 / 导出流程，并先在测试环境恢复演练。
4. 为采购审批、盘点过账、销售导入等敏感操作制定负责人制度。
5. 不要把真实员工个人资料、银行卡凭据或 POS 密钥写入前端；密钥应放 Worker Secrets。

Access 可以保护整个应用入口，但当前应用内还没有按员工角色隐藏按钮或执行细粒度权限校验。角色权限属于上线前下一阶段工作。

## 重要业务说明 / 当前边界

- 所有金额以整数 sen 存储，不用浮点数保存金额。
- 库存数量按货品基本单位保存；采购单位换算字段目前作为主档资料，采购收货录入量仍需使用基本单位。正式使用前要统一箱 / 包 / KG 的换算规则。
- 采购单界面当前每张单录入一项货品行；数据库支持多行，后续应扩展为多行采购编辑器。
- 菜品配方 UI 当前先录入一项原料；API 与数据库支持多项配方行，完整多原料编辑器需要下一迭代。
- POS 导入 API 目前接受已映射到本系统 `recipe_id` 的订单行。正式接 POS 前需做 SKU 映射、订单取消 / 退款冲销、套餐 / 加料规则和失败重试。
- 账户目前支持账户余额流水和支出记录；尚未实现银行对账单导入、自动匹配和锁账。
- 目前没有完整多分店权限、审批工作流、供应商应付账龄、FIFO 成本核算或电子发票功能。
- 这是可继续迭代的内部 ERP MVP，不应当宣称为完整生产级 ERP。

## 关键 API

- `GET /api/health`
- `GET /api/dashboard`
- `GET, POST /api/items`; `PUT /api/items/:id`
- `GET, POST /api/categories`
- `GET, POST /api/suppliers`
- `GET /api/locations`
- `GET, POST /api/movements`
- `GET /api/reorder`
- `GET, POST /api/purchase-orders`
- `GET /api/purchase-orders/:id/lines`
- `POST /api/purchase-orders/:id/receive`
- `GET, POST /api/stock-counts`; `POST /api/stock-counts/:id/post`
- `GET, POST /api/recipes`
- `POST /api/sales/import`
- `GET, POST /api/expenses`
- `GET, POST /api/accounts`
- `GET, POST /api/finance/transactions`
- `GET /api/reports/summary`
- `GET /api/audit`

### POS 导入示例

```json
{
  "source": "your-pos",
  "external_order_id": "POS-ORDER-000123",
  "location_id": 1,
  "total_cents": 2990,
  "lines": [
    { "recipe_id": 1, "quantity": 2, "unit_price_cents": 1495 }
  ]
}
```

订单行必须先映射到系统菜品配方。相同 `external_order_id` 重复提交会返回 duplicate，不会再次扣料。

## 检查

```bash
npm run check
```

数据库迁移已用 SQLite 执行语法检查；正式部署前仍需在 Cloudflare D1 测试环境完整走一遍采购、收货、领料、盘点和 POS 导入流程。
