# 部署 RONIN 到 Cloud Run

一个服务承载客户端网页、API 与 /admin/。容器监听 Cloud Run 注入的 PORT，PostgreSQL 保存数据。Cloud Run 生产环境必须配置数据库和至少 32 字符的管理密钥。

在 Google Cloud 项目中准备 Cloud SQL PostgreSQL，创建 ronin 数据库和应用数据库账号。首次启动由应用自动创建表和项目字典，数据库账号需有目标 schema 的创建及读写权限。Cloud Run 运行服务账号需要 Cloud SQL Client 角色，以及对下面两个 Secret 的访问权限。Cloud SQL 实例与服务尽量使用同区域。

在 Secret Manager 准备：
- ronin-db-password，数据库账号密码
- ronin-admin-token，可以用 openssl rand -hex 32 生成。后台通过该密钥登录，适合首版单管理员使用。

部署前修改以下变量。Cloud Run 需要允许移动客户端访问，管理员接口由独立管理密钥在应用层鉴权。命令使用当前 gcloud 身份上传源码和创建/更新服务。

```sh
RONIN_PROJECT=your-project-id
RONIN_REGION=your-region
RONIN_INSTANCE=your-project-id:your-region:your-sql-instance
RONIN_SERVICE_ACCOUNT=ronin-runtime@your-project-id.iam.gserviceaccount.com

gcloud run deploy ronin \
  --project "$RONIN_PROJECT" --region "$RONIN_REGION" --source . \
  --execution-environment gen2 \
  --allow-unauthenticated --service-account "$RONIN_SERVICE_ACCOUNT" \
  --add-cloudsql-instances "$RONIN_INSTANCE" \
  --set-env-vars "DB_HOST=/cloudsql/$RONIN_INSTANCE,DB_USER=ronin,DB_NAME=ronin" \
  --set-secrets "DB_PASSWORD=ronin-db-password:latest,ADMIN_TOKEN=ronin-admin-token:latest" \
  --max-instances 3
```

服务也可使用 DATABASE_URL 连接外部 PostgreSQL。容器不会退回实例本地磁盘。默认每实例最多五个数据库连接。Cloud Build 源码部署需要项目已启用 Cloud Run、Cloud Build、Artifact Registry、Secret Manager 和 Cloud SQL Admin API，并授予执行部署、构建所需权限。

取得 HTTPS 服务地址后，检查 /healthz 返回 ok，确认 /admin/ 能用管理密钥登录。然后按 README 重新同步生产版移动端，验证一台设备发起、另一台设备应战，确认后台有双方成绩。轮换 Secret 后部署新修订版本以取得新值。

本次交付未在 Google Cloud 项目执行部署。Cloud SQL 实例连接和 Cloud Run 容器需在你的项目中完成验证。

官方参考：[Cloud Run 容器运行约定](https://docs.cloud.google.com/run/docs/container-contract) · [Cloud Run 连接 Cloud SQL PostgreSQL](https://docs.cloud.google.com/sql/docs/postgres/connect-run)

### 可选：邮箱验证码

注册和旧账号绑定邮箱可以要求一次性验证码，默认关闭。若要开启，在 Resend 验证发件域名并创建可发送邮件的 API 密钥，在 Cloud Run 将该密钥通过 Secret Manager 注入为 `RESEND_API_KEY`，同时将已验证域名下的发件地址配置为 `EMAIL_FROM`。新修订启动后进入「运营设置」开启验证。验证码有效期 10 分钟，发送间隔至少 60 秒。后台仅显示邮件服务是否已配置，密钥不会返回到客户端。可用实际收件地址验证投递后再面向用户开启。

[Resend 邮件 API](https://resend.com/features/email-api)
