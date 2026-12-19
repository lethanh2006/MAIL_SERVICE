# Mail: giải thích từng file

Tài liệu này đi qua từng file trong repo `mail`: file đó làm gì, ai gọi nó và vì sao nó có mặt. `COMMON.md` tóm tắt hai luồng (HTTP và gửi mail); đây là bản chi tiết theo file.

Các file khung Nest (`common/filters`, `common/middleware`, `common/logging`, `common/utils`) là bản sao của `todo`. Phần giải thích đầy đủ, kèm thuật ngữ Nest, nằm ở [`todo/FILES.md`](../todo/FILES.md); thuật ngữ RabbitMQ phía gửi (queue, publisher confirm) ở [`auth/FILES.md`](../auth/FILES.md). Ở đây chỉ ghi điểm khác và phần riêng của Mail.

## 1. Service này làm gì

- Gửi email. Mail đọc message từ hàng đợi RabbitMQ `send-otp`, rồi gửi email qua SMTP (mặc định Gmail).
- Hiện chỉ Auth gửi message vào hàng đợi này: email chứa mã OTP đăng nhập (`AuthService.login`, khi mật khẩu đúng).
- Không có API cho client. HTTP chỉ có health. Gateway không chuyển route nào tới Mail.
- Không dùng database hay Redis, không gọi service nào. Cổng 5001.
- Lỗi không trả về cho ai: message lỗi được gửi lại sau (retry) hoặc chuyển vào hàng đợi lỗi (DLQ). Vì vậy Mail là service duy nhất không có `common/errors/` (không có mã lỗi cho client).

## 2. Đường đi của một email

1. Auth tạo OTP, ghi vào Redis, rồi gọi `RabbitMQService.publish('send-otp', { to, subject, body }, requestId)`. Message là JSON, `persistent`, có header `x-request-id`; Auth chờ RabbitMQ xác nhận đã lưu.
2. RabbitMQ giữ message trong queue `send-otp` (durable) tới khi Mail lấy. Mail tắt thì message nằm chờ, không mất.
3. `RabbitMQService` của Mail nhận message:
   - Lấy `x-request-id`; không có hoặc sai định dạng thì tạo UUID mới.
   - Lấy `x-retry-count` (số lần đã thử lại); không có thì là 0.
   - Đọc JSON.
4. `OtpMailConsumer` kiểm tra nội dung bằng `SendMailMessageDto`.
5. `MailSenderService.send` gửi email dạng chữ thuần qua SMTP.
6. Gửi được thì Mail `ack`: RabbitMQ xoá message, log ghi `mail.delivery.completed`.

Khi một bước lỗi:

| Tình huống | Message đi đâu | Log (`event.name`, mức) |
| --- | --- | --- |
| Gửi được | `ack`, RabbitMQ xoá message. | `mail.delivery.completed`, info |
| Không phải JSON, hoặc sai `SendMailMessageDto` | Vào `send-otp.dlq` ngay, không thử lại (gửi lại vẫn sai). | `rabbitmq.message.dead_lettered`, error, `error.code` = `MESSAGE_NOT_RETRYABLE` |
| SMTP lỗi (mất mạng, sai mật khẩu, Gmail từ chối…) và còn lượt | Vào `send-otp.retry`. Sau `MAIL_RETRY_DELAY_MS`, RabbitMQ tự đưa về `send-otp`, `x-retry-count` tăng 1. | `rabbitmq.message.retry_scheduled`, warn |
| SMTP lỗi và đã hết lượt | Vào `send-otp.dlq`. | `rabbitmq.message.dead_lettered`, error, `error.code` = `MESSAGE_RETRIES_EXHAUSTED` |
| Không chép được message sang `send-otp.retry` hoặc `send-otp.dlq` (RabbitMQ lỗi giữa chừng) | `nack` kèm yêu cầu trả về: message gốc quay lại `send-otp`, lượt đếm không tăng. | `rabbitmq.message.requeue_requested`, warn |

Với cấu hình mặc định (`MAIL_MAX_RETRIES=5`, `MAIL_RETRY_DELAY_MS=5000`):

- Một email được thử tối đa 6 lần (1 lần đầu và 5 lần thử lại), chờ tổng cộng khoảng 25 giây, rồi mới vào DLQ.
- OTP của Auth sống 5 phút. Khi tăng hai biến này, giữ tổng thời gian chờ dưới 5 phút; nếu không, email tới nơi thì mã đã hết hạn.

Bảo đảm "ít nhất một lần":

- Message chỉ bị xoá khỏi `send-otp` sau khi email đã gửi, hoặc sau khi bản chép sang `send-otp.retry`/`send-otp.dlq` đã được RabbitMQ xác nhận. Mail chết giữa chừng thì message chưa `ack` được RabbitMQ giao lại, nên không mất.
- Mặt trái: một email có thể được gửi hai lần. Ví dụ Mail tắt ngay sau khi SMTP nhận email nhưng trước khi kịp `ack`. Với OTP, hai email chứa cùng một mã nên không gây hại.

DLQ không có consumer nào đọc: message nằm đó tới khi có người xử lý tay.

- Xem trong RabbitMQ Management UI: `http://127.0.0.1:15672` (cổng `RABBITMQ_UI_HOST_PORT`, đăng nhập bằng `RABBITMQ_USER`/`RABBITMQ_PASSWORD` của `backend/.env`), mục Queues, chọn `send-otp.dlq`, Get messages.
- Mỗi message có header `x-request-id` (để tìm log), `x-retry-count` (đã thử bao nhiêu lần) và `x-original-queue` (`send-otp`).

## 3. Thuật ngữ riêng

| Từ | Nghĩa |
| --- | --- |
| SMTP | Giao thức gửi email. Mail kết nối tới máy chủ SMTP (mặc định `smtp.gmail.com`, cổng 465) và giao email cho máy chủ đó chuyển đi. |
| App Password | Mật khẩu ứng dụng do Google tạo riêng cho SMTP. Gmail không nhận mật khẩu đăng nhập thường. |
| `secure` | `true`: mã hoá TLS ngay khi kết nối (cổng 465). `false`: kết nối thường, rồi nodemailer nâng lên TLS nếu máy chủ hỗ trợ STARTTLS (cổng 587, hoặc SMTP local). |
| nodemailer | Thư viện gửi email cho Node.js. Một `transporter` giữ cấu hình SMTP và gửi email. |
| Mailpit | SMTP giả chạy ở máy dev: giữ email trong giao diện web thay vì gửi thật. Repo không kèm; spec của `environment.ts` dùng nó làm ví dụ cấu hình không cần tài khoản. |
| Consumer | Bên đọc message khỏi queue. Ở đây là `OtpMailConsumer`, đăng ký qua `RabbitMQService`. |
| `ack`, `nack` | Consumer báo đã xử lý xong (`ack`: RabbitMQ xoá message) hoặc chưa xong (`nack`: ở đây là yêu cầu trả message về queue). Message chưa `ack` mà kết nối đứt thì RabbitMQ giao lại. |
| Prefetch | Số message chưa `ack` tối đa RabbitMQ giao cho Mail cùng lúc. Ở Mail đó cũng là số email được gửi song song. |
| Durable, persistent | Queue `durable` và message `persistent` được lưu xuống đĩa, RabbitMQ khởi động lại không mất. |
| TTL của queue (`x-message-ttl`) | Thời gian tối đa một message được nằm trong queue. |
| Dead-letter (cơ chế của RabbitMQ) | Message hết TTL được RabbitMQ chuyển sang exchange và routing key đã khai báo cho queue. `send-otp.retry` dùng cơ chế này để trả message về `send-otp` sau thời gian chờ. |
| DLQ (`send-otp.dlq`) | Queue thường, nơi Mail tự chép message mà nó bỏ cuộc. Tên lấy theo nghĩa "dead-letter queue", không dùng cơ chế dead-letter ở trên. |
| Default exchange (`''`) | Exchange có sẵn của RabbitMQ: chuyển message thẳng tới queue trùng tên với routing key. `sendToQueue` gửi qua exchange này. |
| `waitForConfirms` | Chờ RabbitMQ xác nhận đã nhận mọi message vừa gửi trên confirm channel (xem "Publisher confirm" ở `auth/FILES.md`). |

## 4. Cây thư mục

```text
mail/
├── .github/, eslint.config.mjs, .prettierrc, nest-cli.json, tsconfig.build.json   giống todo
├── tsconfig.json                          kiểm tra kiểu chặt hơn todo
├── .env.example, .gitignore, package.json, package-lock.json
├── COMMON.md, FILES.md
└── src/
    ├── main.ts, app.module.ts, core/core.module.ts
    ├── common/
    │   ├── config/environment.ts          kiểm tra và chuẩn hoá biến môi trường
    │   └── filters/ interfaces/ logging/ middleware/ utils/     giống todo
    └── modules/
        ├── health/                        readiness = RabbitMQ + SMTP
        ├── mail/                          consumer, gửi SMTP, DTO của message
        └── rabbitmq/                      kết nối, nhận message, retry, DLQ
```

## 5. File ở gốc repo

`.github/`, `eslint.config.mjs`, `.prettierrc`, `nest-cli.json`, `tsconfig.build.json` giống hệt todo. `.gitignore` như todo (chỉ khác ký tự xuống dòng ở một dòng).

### `tsconfig.json`

Khác todo ở mức kiểm tra kiểu:

| Tuỳ chọn | Mail | Todo | Tác dụng |
| --- | --- | --- | --- |
| `strict` | `true` | không bật (chỉ `strictNullChecks`, còn `noImplicitAny` và `strictBindCallApply` tắt) | Bật mọi kiểm tra chặt, gồm `noImplicitAny` (biến không rõ kiểu là lỗi) và `strictPropertyInitialization` (thuộc tính class phải được gán). |
| `noUncheckedIndexedAccess` | `true` | không có | `obj[key]`, `arr[i]` có kiểu `T \| undefined`, buộc kiểm tra trước khi dùng. |
| `noFallthroughCasesInSwitch` | `true` | `false` | Một `case` có code mà không `break`/`return` là lỗi. |

Vì có `strictPropertyInitialization`, các trường của DTO viết `to!: string`: dấu `!` báo TypeScript rằng class-transformer sẽ gán giá trị, không phải constructor.

### `package.json`

Script như todo, trừ `npm test` chạy `jest --runInBand` (từng file một). Dependency khác todo:

| Gói | Vì sao |
| --- | --- |
| bỏ `mongoose`, `@nestjs/mongoose` | Mail không có database. |
| `amqplib` | Client RabbitMQ: kết nối, khai báo queue, nhận và gửi message. |
| `nodemailer`, `@types/nodemailer` (dev) | Gửi email qua SMTP. |

### `.env.example`

Mọi biến được `common/config/environment.ts` kiểm tra lúc khởi động; cột "Mặc định" là giá trị dùng khi biến không có hoặc rỗng.

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `NODE_ENV` | | Chỉ ảnh hưởng log: khi không có `LOG_FORMAT`, `production` hoặc `test` cho ra JSON, giá trị khác cho ra dạng dễ đọc; cũng là tên môi trường trong log khi thiếu `DEPLOYMENT_ENVIRONMENT`. |
| `PORT` | 5001 | Cổng HTTP (chỉ có health), 1–65535. |
| `SMTP_HOST` | `smtp.gmail.com` | Máy chủ SMTP. |
| `SMTP_PORT` | 465 | Cổng SMTP, 1–65535. |
| `SMTP_SECURE` | `true` | Xem `secure` ở mục 3. Chỉ nhận `true` hoặc `false`. |
| `SMTP_CONNECTION_TIMEOUT_MS` | 3000 | Chờ kết nối tới SMTP tối đa bao lâu, 500–30000 ms. |
| `SMTP_AUTH` | `true` | Không có trong file mẫu. `false` thì không gửi tài khoản, dùng cho SMTP local không cần đăng nhập. |
| `SMTP_USER`, `SMTP_PASS` | | Bắt buộc khi `SMTP_AUTH` là `true`: thiếu thì service không khởi động. Với Gmail, `SMTP_PASS` là App Password. |
| `MAIL_FROM` | `SMTP_USER`, nếu trống thì `NRApp Local <noreply@nrapp.local>` | Người gửi hiện trên email. |
| `RABBITMQ_HOST` | `localhost` | Máy RabbitMQ. Cũng nhận tên cũ `Rabbitmq_Host`. |
| `RABBITMQ_PORT` | 5672 | Cổng AMQP. Cũng nhận `RABBITMQ_AMQP_HOST_PORT` rồi `Rabbitmq_Port`, theo thứ tự đó. |
| `RABBITMQ_USER`, `RABBITMQ_PASSWORD` | `guest` | Tài khoản RabbitMQ. Cũng nhận `Rabbitmq_Username`, `Rabbitmq_Password`. |
| `MAIL_QUEUE` | `send-otp` | Queue đọc message. Phải trùng tên Auth gửi; Auth viết cứng `'send-otp'`. |
| `MAIL_PREFETCH` | 5 | Số email xử lý song song, 1–100. |
| `MAIL_RETRY_QUEUE` | `send-otp.retry` | Queue chờ thử lại. |
| `MAIL_DEAD_LETTER_QUEUE` | `send-otp.dlq` | Queue chứa message bỏ cuộc. |
| `MAIL_MAX_RETRIES` | 5 | Số lần thử lại, 0–20; 0 là lỗi lần đầu vào DLQ luôn. |
| `MAIL_RETRY_DELAY_MS` | 5000 | Thời gian chờ giữa hai lần thử, 1000–3600000 ms. Đổi giá trị này phải xoá queue retry cũ trước (xem `rabbitmq.service.ts`). |
| `LOG_LEVEL`, `LOG_FORMAT`, `DEPLOYMENT_ENVIRONMENT` | | Như todo. |

Hai điều cần biết khi đặt biến:

- **Tên mới thắng tên cũ.** Khi có cả `RABBITMQ_HOST` và `Rabbitmq_Host`, Mail dùng `RABBITMQ_HOST`.
  - Chạy `npm run dev`: script truyền tên cũ (`Rabbitmq_Host=127.0.0.1`…), còn `backend/.env` có `RABBITMQ_USER`, `RABBITMQ_PASSWORD`, `RABBITMQ_AMQP_HOST_PORT`. Hai nguồn cho cùng giá trị nên không vấn đề.
  - Chạy container (`npm run docker:up`): Compose chỉ đặt tên cũ (`Rabbitmq_Host=rabbitmq`) và đưa `mail/.env` vào container. Vì vậy `mail/.env` **không được** có `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_USER`, `RABBITMQ_PASSWORD`. Chép nguyên `.env.example` thì `RABBITMQ_HOST=localhost` thắng và container Mail không tới được RabbitMQ.
- **`LOG_LEVEL`, `LOG_FORMAT`, `DEPLOYMENT_ENVIRONMENT`, `NODE_ENV` chỉ có tác dụng khi là biến môi trường thật**, ghi trong `.env` không đổi gì. Lý do: `appLogger` được tạo lúc import `core.module.ts`, trước khi `ConfigModule` đọc file `.env`. Mọi service trừ Gateway đều như vậy, xem `todo/FILES.md`.

### `COMMON.md`, `.github/CI.md`

`COMMON.md`: luồng HTTP, luồng gửi mail, trách nhiệm từng thư mục của `common/`, ghi chú `SMTP_AUTH`. `CI.md` như todo.

## 6. Khởi động: `main.ts`, `app.module.ts`, `core/`

### `src/main.ts`

Như todo, trừ:

- Không có `dns.setServers`: lệnh đó chỉ để phân giải `mongodb+srv`, Mail không dùng MongoDB.
- Không bật CORS: không trình duyệt nào gọi Mail.
- Không có `ValidationPipe`: không route nào nhận body. Message RabbitMQ được kiểm tra trong `OtpMailConsumer`.
- Cổng lấy từ `ConfigService.getOrThrow('PORT')`, đã được `validateEnvironment` kiểm tra và đổi thành số.

`enableShutdownHooks()` giữ nguyên: khi tắt, `RabbitMQService` đóng kết nối và `MailSenderService` đóng transporter. Cấu hình sai (ví dụ thiếu `SMTP_PASS`) làm khởi động thất bại: log `process.bootstrap.failed` rồi thoát với mã 1.

### `src/app.module.ts`

Thứ tự import: `ConfigModule`, `CoreModule`, `RabbitMQModule`, `HealthModule`, `MailModule`.

`ConfigModule.forRoot({ isGlobal: true, envFilePath: ['../.env', '.env'], validate: validateEnvironment })`:

- Đọc file như todo: `backend/.env` trước, rồi `mail/.env`; biến môi trường thật thắng cả hai.
- `validate` chạy một lần lúc khởi động trên toàn bộ biến và trả object đã chuẩn hoá. Vì vậy `ConfigService.get('PORT')` trả số `5001`, không phải chuỗi `'5001'`, và `SMTP_SECURE` là boolean.

### `src/core/core.module.ts`

Như todo nhưng chỉ còn `LoggerLifecycleService`, `GlobalExceptionFilter` (qua `APP_FILTER`) và `RequestIdMiddleware` cho mọi route. Không có `StructuredLoggerService`, không có `GatewaySignatureService` (không ai gọi Mail qua Gateway) nên cũng không import `ConfigModule`.

## 7. `src/common/`

### `config/environment.ts`

`validateEnvironment(config)` kiểm tra biến môi trường. Mail, Auth và Gateway có thư mục `common/config/`; ở Mail nó là bước kiểm tra toàn bộ cấu hình lúc khởi động. Cấu hình sai làm service dừng ngay với câu báo rõ ràng, thay vì tới lúc gửi email đầu tiên mới lỗi.

| Hàm | Làm gì | Câu báo lỗi |
| --- | --- | --- |
| `requiredString(config, name)` | Bắt buộc có chuỗi khác rỗng; bỏ khoảng trắng hai đầu. | `Thiếu biến môi trường bắt buộc SMTP_USER` |
| `optionalString(value, fallback)` | Chuỗi rỗng hoặc không có thì dùng mặc định. | |
| `integer(value, fallback, name, min, max)` | Không có thì dùng mặc định; không phải số nguyên hoặc ngoài khoảng thì lỗi. | `MAIL_RETRY_DELAY_MS phải là số nguyên từ 1000 đến 3600000` |
| `booleanValue(value, fallback, name)` | Chỉ nhận `true`/`false` (chuỗi hoặc boolean). | `SMTP_SECURE chỉ chấp nhận true hoặc false` |

Kết quả là `{ ...config, ...các biến đã chuẩn hoá }`, nên các biến khác (ví dụ `LOG_LEVEL`) vẫn còn. Interface `MailEnvironment` liệt kê kiểu của từng biến.

### Các file giống todo

- `filters/global-exception.filter.ts`, `middleware/request-id.middleware.ts`, `utils/error.util.ts` giống hệt todo.
- `toError` được dùng ở `mail-sender.service.ts` và `rabbitmq.service.ts` để lấy câu lỗi từ một giá trị `unknown` khi ghi log.
- `interfaces/request-context.interface.ts`: như todo nhưng không có `user`, vì không route nào cần đăng nhập.
- `logging/logger.ts`: như todo, tên service `mail`, ngữ cảnh Nest `Mail`.

Mail không có `errors/`, `decorators/`, `guards/`, `security/`, `enums/`. Không có client nào để trả mã lỗi; health dùng exception có sẵn của Nest.

## 8. `src/modules/rabbitmq/`

### `rabbitmq.module.ts`

`@Global()`: `RabbitMQService` dùng được ở mọi module (`MailModule`, `HealthModule`) mà không cần import module này.

### `retry-policy.ts`

Hai hàm thuần, không cần RabbitMQ để test.

`decideRetry(currentRetryCount, maximumRetries, retryable)` trả `{ destination, nextRetryCount }`:

| Điều kiện | `destination` |
| --- | --- |
| `retryable` và `currentRetryCount < maximumRetries` | `retry` |
| Lỗi không đáng thử lại, hoặc đã hết lượt | `dead-letter` |

- `nextRetryCount` luôn là `currentRetryCount + 1`.
- Số đếm âm hoặc không phải số nguyên được coi là 0.

`retryCountFrom(headers)` đọc header `x-retry-count`. Header không có, không phải số nguyên hoặc âm thì trả 0.

### `rabbitmq.service.ts`: `RabbitMQService`

File này export `RabbitMQService`, kiểu `RabbitMessage` (`content`, `queueName`, `requestId`, `retryCount`: thứ handler nhận), `RabbitSubscriptionOptions` (`retryQueue`, `deadLetterQueue`, `maxRetries`, `retryDelayMs`) và lỗi `NonRetryableMessageError` (handler ném lỗi này khi thử lại cũng vô ích).

**Kết nối**

- `onModuleInit`: thử kết nối. Không được thì ghi cảnh báo `Không thể kết nối RabbitMQ` và cứ 5 giây thử lại (mỗi lần hỏng ghi `Kết nối lại RabbitMQ thất bại`). Service vẫn khởi động; readiness báo `rabbitmq: down`, message nằm chờ trong queue.
- `connect()`:
  1. `amqp.connect` với host, cổng, tài khoản đã kiểm tra.
  2. `createConfirmChannel()`: channel có xác nhận, để `waitForConfirms` dùng được.
  3. `prefetch(MAIL_PREFETCH)`.
  4. Gắn xử lý cho sự kiện lỗi và đóng của connection và channel.
  5. Đăng ký lại mọi subscription đã lưu. Đăng ký lỗi thì đóng cả channel lẫn connection rồi báo lỗi, để lần thử sau làm lại từ đầu.
- `ensureConnection()`: nhiều lời gọi cùng lúc dùng chung một lần kết nối (`connectionPromise`).
- Mất kết nối, channel bị đóng, hoặc RabbitMQ huỷ consumer (callback nhận `null`): bỏ connection và channel hiện tại, thử kết nối lại sau 5 giây.
  - `scheduleReconnect` chỉ giữ một timer.
  - Timer gọi `unref()` để không giữ process sống khi mọi thứ khác đã dừng.
- `isReady()`: có connection và channel. Health dùng hàm này.
- `onModuleDestroy`: đánh dấu đang tắt (không kết nối lại nữa), huỷ timer, đóng channel rồi connection. Message chưa `ack` được RabbitMQ trả về queue.

**Đăng ký nhận message**

`subscribe(queueName, handler, options)` lưu subscription vào `subscriptions` (để đăng ký lại sau mỗi lần kết nối lại), và đăng ký ngay nếu đang có channel.

`registerSubscription` khai báo ba queue rồi bắt đầu nhận:

| Queue | Khai báo | Vai trò |
| --- | --- | --- |
| `send-otp` | `durable` | Queue chính. Auth cũng khai báo `durable` và không có tham số khác; hai bên phải khai báo giống nhau. |
| `send-otp.retry` | `durable`, `x-message-ttl = MAIL_RETRY_DELAY_MS`, `x-dead-letter-exchange = ''`, `x-dead-letter-routing-key = send-otp` | Không ai đọc. Message nằm đủ thời gian chờ thì RabbitMQ chuyển nó về `send-otp`. |
| `send-otp.dlq` | `durable` | Message bỏ cuộc. |

`channel.consume('send-otp', …)` dùng `ack` thủ công (mặc định của amqplib): message chỉ bị xoá khi Mail gọi `ack`.

RabbitMQ từ chối khai báo lại một queue đã có với tham số khác (lỗi `PRECONDITION_FAILED`, channel bị đóng). TTL nằm trong tham số của `send-otp.retry`. Vì vậy đổi `MAIL_RETRY_DELAY_MS` khi queue đó đã tồn tại thì Mail không đăng ký được: không nhận message nào và cứ 5 giây thử lại. Cách đổi:

1. Chờ `send-otp.retry` trống.
2. Xoá queue đó trong RabbitMQ Management UI.
3. Khởi động lại Mail.

**Xử lý một message (`processMessage`)**

1. `requestIdFrom`: dùng header `x-request-id` nếu khớp `SAFE_REQUEST_ID`, không thì tạo UUID.
2. `retryCountFrom(headers)`.
3. Mọi bước sau chạy trong `runWithLogContext({ request_id })`: mọi dòng log trong lúc xử lý tự có `request_id`, nối được với log của Gateway và Auth cho cùng lần đăng nhập.
4. `parseContent`: `JSON.parse`; hỏng thì `NonRetryableMessageError`.
5. Gọi handler; xong thì `channel.ack`.
6. Handler ném lỗi thì gọi `moveFailedMessage`. Kết quả là DLQ thì ghi log error `rabbitmq.message.dead_lettered`, kèm:
   - `error.id`;
   - `error.code`: `MESSAGE_NOT_RETRYABLE` hoặc `MESSAGE_RETRIES_EXHAUSTED`;
   - `retry_count`;
   - tên, câu lỗi và stack.
7. `processMessage` được gọi kiểu `void` từ callback của `consume`, nên lỗi cuối cùng bị bắt lại (`.catch(() => undefined)`) để không thành unhandled rejection.

**`moveFailedMessage`**

1. `decideRetry(x-retry-count, MAIL_MAX_RETRIES, lỗi không phải NonRetryableMessageError)` chọn `send-otp.retry` hoặc `send-otp.dlq`.
2. Chép message sang queue đó:
   - Giữ nguyên nội dung, `persistent`, `contentType` (mặc định `application/json`) và `correlationId`.
   - Header cũ được giữ, thêm `x-request-id`, `x-original-queue` và `x-retry-count` bằng lượt mới.
3. `waitForConfirms()` rồi mới `ack` bản gốc: không lúc nào message chỉ còn trong bộ nhớ của Mail.
4. Chép hoặc chờ xác nhận lỗi: `nack(message, false, true)` trả bản gốc về queue và ghi `rabbitmq.message.requeue_requested`. `nack` cũng lỗi (channel đã đóng) thì chỉ ghi cảnh báo: RabbitMQ tự trả message chưa `ack` khi channel đóng.

Mail không tự ghi nội dung email (người nhận, tiêu đề, mã OTP) vào log. Chỉ câu lỗi của SMTP được ghi nguyên văn ở `rabbitmq.message.dead_lettered`.

## 9. `src/modules/mail/`

### `mail.module.ts`

- Provider: `MailSenderService`, `OtpMailConsumer`.
- Export `MailSenderService` cho `HealthModule`.
- Không có controller.

### `dto/send-mail-message.dto.ts`: `SendMailMessageDto`

Hợp đồng giữa Auth và Mail: Auth gửi đúng ba trường này (`auth/src/modules/auth/auth.service.ts`).

| Trường | Kiểm tra |
| --- | --- |
| `to` | Địa chỉ email hợp lệ, tối đa 320 ký tự. |
| `subject` | Chuỗi khác rỗng, tối đa 200 ký tự. |
| `body` | Chuỗi khác rỗng, tối đa 10000 ký tự. |

Consumer kiểm tra với `forbidNonWhitelisted`: message có trường lạ bị coi là sai và vào DLQ. Muốn thêm trường thì sửa DTO này và chạy Mail mới trước, rồi mới đổi Auth.

### `otp-mail.consumer.ts`: `OtpMailConsumer`

- `onModuleInit`: `subscribe(MAIL_QUEUE, handleMessage, { MAIL_RETRY_QUEUE, MAIL_DEAD_LETTER_QUEUE, MAIL_MAX_RETRIES, MAIL_RETRY_DELAY_MS })`.
- `handleMessage(message)`:
  1. `plainToInstance(SendMailMessageDto, message.content)` rồi `validate` với `whitelist` và `forbidNonWhitelisted`.
  2. Sai thì ném `NonRetryableMessageError('Thông điệp gửi mail không đúng định dạng')`: message vào DLQ, không thử lại.
  3. `mailSenderService.send(dto)`. Lỗi SMTP được ném tiếp để `RabbitMQService` thử lại.
  4. Ghi `mail.delivery.completed` với tên queue, `retry_count`, `request_id`.

Tên có "Otp" vì hiện chỉ dùng cho OTP, nhưng consumer gửi bất kỳ email `{ to, subject, body }` nào. Nội dung email do Auth soạn.

### `mail-sender.service.ts`: `MailSenderService`

- Constructor tạo một `transporter` nodemailer:
  - Lấy `host`, `port`, `secure`, `connectionTimeout` từ biến môi trường.
  - `auth` chỉ có khi `SMTP_AUTH` là `true`.
  - `from` lấy từ `MAIL_FROM`.
- `send({ to, subject, body })`:
  - `sendMail({ from, to, subject, text: body })`: email chữ thuần, không HTML.
  - Gửi được thì ghi nhớ "SMTP ổn" trong 60 giây.
  - Lỗi thì ghi nhớ "SMTP hỏng" trong 15 giây rồi ném lỗi lại.
- `verifyConnection()` (readiness dùng):
  - Còn trong thời gian ghi nhớ thì trả kết quả cũ, không kết nối SMTP.
  - Hết hạn thì gọi `transporter.verify()` (kết nối và đăng nhập thử) và ghi nhớ kết quả. Lỗi thì ghi cảnh báo `SMTP chưa sẵn sàng: …`.
  - Nhiều lời gọi cùng lúc dùng chung một lần kiểm tra.
  - Lý do: Compose hỏi `/health` 10 giây một lần. Không ghi nhớ thì mỗi lần hỏi là một phiên đăng nhập SMTP.
- `onModuleDestroy`: `transporter.close()`.

Hệ quả: một lần gửi lỗi bất kỳ, kể cả do người nhận, làm readiness báo `smtp: down` trong 15 giây.

## 10. `src/modules/health/`

| Route | Trả về |
| --- | --- |
| `GET /health/live` | `{ status: 'ok', service: 'mail' }`, chỉ báo process còn sống. |
| `GET /health`, `GET /health/ready` | Readiness: `{ status: 'ok', service: 'mail', dependencies: { rabbitmq, smtp } }` khi cả hai `up`. |

- Khác todo: `/health` không có đuôi là readiness. Healthcheck của Compose cho Mail gọi `/health`.
- `rabbitmq` lấy từ `RabbitMQService.isReady()`; `smtp` lấy từ `MailSenderService.verifyConnection()`.
- Một trong hai `down` thì `HealthService` ném `ServiceUnavailableException`. Như ở todo, filter trả status 503 nhưng body là `INTERNAL_ERROR` kèm `errorId`. Log ghi `error.code = SERVICE_UNAVAILABLE` nhưng không ghi phụ thuộc nào hỏng.
- Muốn biết phụ thuộc nào hỏng, tìm cảnh báo trong log: `SMTP chưa sẵn sàng`, hoặc `Không thể kết nối RabbitMQ`, `RabbitMQ đã ngắt kết nối`, `Kết nối lại RabbitMQ thất bại`.
- `health.module.ts` import `MailModule` để lấy `MailSenderService`. `RabbitMQService` có sẵn vì `RabbitMQModule` là global.

## 11. Test

Chạy `npm test`. Không bài nào cần RabbitMQ hay SMTP thật.

| File | Kiểm tra |
| --- | --- |
| `common/config/environment.spec.ts` | Giá trị mặc định; nhận tên biến RabbitMQ cũ; thiếu `SMTP_PASS` thì dừng khởi động; SMTP local kiểu Mailpit không cần tài khoản (`SMTP_AUTH=false`); cổng không phải số thì từ chối. |
| `common/filters/global-exception.filter.spec.ts` | Như todo: lỗi 4xx kèm `requestId` thật, không lấy id do client gửi; lỗi 5xx không lộ câu lỗi và trường nội bộ, có ghi log kèm route; lỗi không xác định bị ẩn câu lỗi. |
| `common/middleware/request-id.middleware.spec.ts` | Như todo. |
| `modules/health/health.service.spec.ts` | Ready khi RabbitMQ và SMTP đều hoạt động; 503 khi SMTP không sẵn sàng. |
| `modules/rabbitmq/retry-policy.spec.ts` | Lỗi tạm thời vào retry khi còn lượt; hết lượt thì vào DLQ; lỗi dữ liệu không retry; đọc `x-retry-count` an toàn. |

Chưa có test cho `rabbitmq.service.ts`, `otp-mail.consumer.ts` và `mail-sender.service.ts`. Thử tay bằng luồng đăng nhập thật thì nhớ rằng Mail gửi Gmail thật.

## 12. Khi cần thay đổi

- **Thêm một loại email** (ví dụ quên mật khẩu):
  - Cách đơn giản: phía gửi soạn `{ to, subject, body }` và gửi vào `send-otp`. Mail không cần sửa.
  - Cần queue riêng: thêm một consumer gọi `rabbitMQService.subscribe` với queue retry và DLQ riêng, thêm biến vào `environment.ts` (kèm spec) và `.env.example`.
- **Đổi hình dạng message**: sửa `SendMailMessageDto` và chạy Mail mới trước, rồi mới đổi Auth. Làm ngược lại thì message mới vào DLQ.
- **Đổi thời gian chờ retry**: xoá `send-otp.retry` trước (mục 8).
- **Thử mà không gửi Gmail thật**: chạy một SMTP local (ví dụ Mailpit ở `127.0.0.1:1025`) rồi đặt `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, `SMTP_SECURE=false`, `SMTP_AUTH=false`. Đặt bằng biến môi trường, hoặc trong `mail/.env` nếu `backend/.env` không có các biến này (file đọc trước thắng).
- **Xem message bị bỏ**: RabbitMQ Management UI, queue `send-otp.dlq` (mục 2).
