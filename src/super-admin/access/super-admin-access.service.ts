import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { PLATFORM_ROLE_CODE } from '../../identity/identity.constants';

@Injectable()
export class SuperAdminAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async verifySuperAdminAccess(userId: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedException();
    }

    const user = await this.prisma.appUser.findUnique({
      where: { id: String(userId) },
      include: {
        platformRoles: {
          where: {
            status: 'ACTIVE',
            roleCode: PLATFORM_ROLE_CODE,
          },
        },
      },
    });

    if (!user || user.accountStatus !== 'ACTIVE') {
      throw new UnauthorizedException();
    }

    if (user.platformRoles.length === 0) {
      throw new ForbiddenException('Platform super-admin access required.');
    }
  }
}
