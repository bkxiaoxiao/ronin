# RONIN 客户端和管理后台

当前入口已切换到连接 API 的客户端。前一版界面仍可直接打开 site/public/index.html。

## 本地启动

需要 Node.js 24。首次启动时创建本地管理密钥，已有 .env 时保留原文件。

```sh
npm ci
test -f .env || (umask 077; printf 'ADMIN_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env)
npm run build
npm start
```

客户端 http://localhost:8080/ ，后台 http://localhost:8080/admin/ 。后台用 .env 中的 ADMIN_TOKEN 登录。开发数据库保存在 .data/ronin。测试使用临时数据库，不写入本地演示数据。

```sh
npm test
```

## 客户端

两个平台共用 Capacitor 客户端。平台工程位于 ios/App 和 android。先运行后端，再打包本地开发版本。

```sh
VITE_IOS_API_URL=http://localhost:8080 \
VITE_ANDROID_API_URL=http://10.0.2.2:8080 npm run mobile:sync
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -sdk iphonesimulator
cd android
./gradlew assembleDebug
```

Android 需要 JDK 21 与 Android SDK Platform 36、Platform Tools 和 Build Tools 35/36，并通过 ANDROID_HOME 或 android/local.properties 指向 SDK。iOS 发布需用自己的 Team 和签名。Android 发布需配置自己的签名密钥。当前应用标识为 com.roninfit.arena。真机不能用模拟器的本机地址，部署后在项目根目录运行：

```sh
VITE_API_BASE_URL=https://YOUR-RUN-SERVICE.run.app npm run mobile:sync
```

原型支持六项自重训练，使用摄像头自动计次或累计有效姿势时长、累计 XP 和查看历史。好友 PK 在客户端内发起及查看结果，无系统推送。可以粘贴对方武士页的好友码（两位字母加六位数字，如 AB123456）、从附近列表选择，或从近七天的项目榜邀请。指定邀请仅由发起者及指定接收者查看，且只允许接收者应战。开放挑战码也使用两位字母加六位数字。已经分享的旧挑战码仍可使用。好友挑战统一为 60 秒，按次数结算。新挑战和项目榜使用客户端摄像头识别成绩。历史手动训练记录仍可查看，旧邀请会标明成绩来源。摄像头识别结果由客户端提交，尚未引入服务端防作弊。

用户主动开启附近发现后，系统才申请定位权限。客户端仅发送两位小数的经纬度，列表仅显示粗略距离范围。24 小时后停止展示，过期记录在附近列表查询时清理。关闭会立即删除定位记录。注册使用唯一用户名和邮箱，用户名和邮箱均不区分大小写。登录使用邮箱和密码。旧档案可在「我的武士」绑定邮箱和密码，之后可在其他设备登录原档案。邮箱验证码默认关闭，可在后台「运营设置」开启。网页摄像头需要 HTTPS 或 localhost。相机在主动开启后启动，离开训练、退出页面或退至后台时关闭。

五个计次项目使用姿态关键点识别完整动作。平板支撑要求肩、髋、踝对齐并保持支撑，稳定约 0.4 秒后开始累计，姿态无效或关键点不可见时暂停，恢复后续计。视频和姿态关键点均在设备上处理，服务端只接收分数、用时及成绩来源。动作规则和识别准确率仍需多机位真机验证。

后台可查看用户、训练和挑战，停用用户和运动项目，以及设置每日总次数和首页公告。管理列表展示最近 100 条，顶部显示全量计数。

## Cloud Run

部署指南见 [CLOUD-RUN.md](CLOUD-RUN.md)，包含 Cloud SQL、Secret Manager、构建部署和上线检查。

## 早期 UI 原型

原型不依赖服务端，打开 site/public/index.html 即可。Stitch 项目与设计记录位于 .stitch/。


后台「运动项目」可单独调整各动作的识别容错档位。-5 最严格，0 沿用标准规则，+5 最宽松。每档影响使用该档位的关节角度阈值 2° 或相对距离阈值 0.02（参考长度的 2%），关键点可见性、完整动作和计时规则仍需满足。每轮开始时读取并固定档位。好友 PK 应战沿用发起方该轮的档位。
