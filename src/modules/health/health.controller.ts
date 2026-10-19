import { Controller, Get } from '@nestjs/common';

import { HealthService } from './health.service';

/**
 * Healthcheck cho Compose: `/health/live` báo process còn sống, `/health` và `/health/ready` báo
 * các phụ thuộc đã sẵn sàng.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('live')
  getLiveness() {
    return this.healthService.getLiveness();
  }

  @Get(['', 'ready'])
  getReadiness() {
    return this.healthService.getReadiness();
  }
}
