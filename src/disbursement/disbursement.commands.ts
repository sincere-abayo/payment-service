import { Injectable, OnModuleInit } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { CommandRegistry } from '../master/command.registry';
import { DisbursementService } from './disbursement.service';

@Injectable()
export class DisbursementCommands implements OnModuleInit {
  private initialized = false;

  constructor(
    private readonly registry: CommandRegistry,
    private readonly disbursementService: DisbursementService,
  ) {}

  onModuleInit() {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    this.registry.register({
      code: 'DSB_INIT_3C4D',
      description: 'Initiate a disbursement batch.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => {
        return this.disbursementService.initiateBatch(context.tenantId, payload);
      },
    });

    this.registry.register({
      code: 'DSB_QUOTE_6H7J',
      description: 'Preview fees, what each recipient receives and (autoCollect) what the funding phone pays, without creating a batch.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => {
        return this.disbursementService.quoteBatch(context.tenantId, payload);
      },
    });

    this.registry.register({
      code: 'DSB_STATUS_4E5F',
      description: 'Get disbursement batch status by ID.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => {
        return this.disbursementService.getBatchStatus(context.tenantId, payload);
      },
    });

    this.registry.register({
      code: 'WDR_INIT_5E6F',
      description: 'Initiate a single mobile-money withdrawal/cashout.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => {
        return this.disbursementService.initiateWithdraw(context.tenantId, payload);
      },
    });

    this.registry.register({
      code: 'WDR_STATUS_7G8H',
      description: 'Get withdrawal/cashout status by withdrawal batch ID.',
      roles: [Role.TENANT],
      requiresJwt: false,
      requiresApiKey: true,
      handler: async (payload, context) => {
        return this.disbursementService.getWithdrawStatus(context.tenantId, payload);
      },
    });
  }
}
