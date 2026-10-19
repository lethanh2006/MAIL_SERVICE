import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import { MailSenderService } from '../mail/mail-sender.service';
import { RabbitMQService } from '../rabbitmq/rabbitmq.service';

export interface Health {
  status: 'ok' | 'error';
  service: 'mail';
  dependencies?: Record<string, 'up' | 'down'>;
}

@Injectable()
export class HealthService {
  constructor(
    private readonly rabbitMQ: RabbitMQService,
    private readonly mailSender: MailSenderService,
  ) {}

  getLiveness(): Health {
    return { status: 'ok', service: 'mail' };
  }

  async getReadiness(): Promise<Health> {
    const dependencies: Record<string, 'up' | 'down'> = {
      rabbitmq: this.rabbitMQ.isReady() ? 'up' : 'down',
      smtp: (await this.mailSender.verifyConnection()) ? 'up' : 'down',
    };
    const ready = Object.values(dependencies).every((state) => state === 'up');
    const result: Health = {
      status: ready ? 'ok' : 'error',
      service: 'mail',
      dependencies,
    };
    if (!ready) throw new ServiceUnavailableException(result);
    return result;
  }
}
