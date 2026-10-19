import { Module } from '@nestjs/common';

import { MailSenderService } from './mail-sender.service';
import { OtpMailConsumer } from './otp-mail.consumer';

@Module({
  providers: [MailSenderService, OtpMailConsumer],
  exports: [MailSenderService],
})
export class MailModule {}
