import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { HelpVideosService } from './help-videos.service';
import { DEFAULT_HELP_VIDEO_SEEDS } from './help-videos.seed-data';
import {
  canRoleViewHelpVideo,
  extractYoutubeVideoId,
} from './help-videos.util';

describe('HelpVideosService & helpers', () => {
  it('should extract YouTube video IDs from standard, short, embed, shorts, and raw ID formats', () => {
    expect(
      extractYoutubeVideoId('https://www.youtube.com/watch?v=PT8nvBQWiBw&list=PL123'),
    ).toBe('PT8nvBQWiBw');
    expect(extractYoutubeVideoId('https://youtu.be/z-wfXwS-uBA?si=abc')).toBe(
      'z-wfXwS-uBA',
    );
    expect(
      extractYoutubeVideoId('https://www.youtube.com/embed/0k4z-cfQAWw'),
    ).toBe('0k4z-cfQAWw');
    expect(
      extractYoutubeVideoId('https://youtube.com/shorts/rL9FzOrcfAo'),
    ).toBe('rL9FzOrcfAo');
    expect(extractYoutubeVideoId('gMHhIHq0mFY')).toBe('gMHhIHq0mFY');
    expect(() => extractYoutubeVideoId('https://example.com/bad')).toThrow(
      BadRequestException,
    );
  });

  it('should include all 40 playlist entries with clean active and legacy defaults', () => {
    expect(DEFAULT_HELP_VIDEO_SEEDS).toHaveLength(40);
    const activeCount = DEFAULT_HELP_VIDEO_SEEDS.filter((v) => v.isActive).length;
    const inactiveCount = DEFAULT_HELP_VIDEO_SEEDS.filter(
      (v) => !v.isActive,
    ).length;
    expect(activeCount).toBe(35);
    expect(inactiveCount).toBe(5);
  });

  it('should filter active videos strictly by targetRoles and ALL wildcard', () => {
    const waiterVid = {
      isActive: true,
      targetRoles: ['OWNER_ADMIN', 'MANAGER', 'WAITER'],
    };
    const hiddenVid = {
      isActive: false,
      targetRoles: ['ALL'],
    };
    const sharedVid = {
      isActive: true,
      targetRoles: ['ALL'],
    };

    expect(canRoleViewHelpVideo(waiterVid, 'WAITER')).toBe(true);
    expect(canRoleViewHelpVideo(waiterVid, 'CASHIER')).toBe(false);
    expect(canRoleViewHelpVideo(waiterVid, 'OWNER_ADMIN')).toBe(true);
    expect(canRoleViewHelpVideo(waiterVid, 'MANAGER')).toBe(true);
    expect(canRoleViewHelpVideo(hiddenVid, 'WAITER')).toBe(false);
    expect(canRoleViewHelpVideo(sharedVid, 'CASHIER')).toBe(true);
  });

  it('should filter listForStaff by signed-in roleCode and enforce Super Admin guard on writes', async () => {
    const prisma = {
      helpTutorialVideo: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'v1',
            youtubeVideoId: 'PT8nvBQWiBw',
            title: 'How Waiters Order Food',
            targetRoles: ['OWNER_ADMIN', 'MANAGER', 'WAITER'],
            isActive: true,
            sortOrder: 1,
          },
          {
            id: 'v2',
            youtubeVideoId: 'z-wfXwS-uBA',
            title: 'Cashier Part 1',
            targetRoles: ['OWNER_ADMIN', 'MANAGER', 'CASHIER'],
            isActive: true,
            sortOrder: 2,
          },
        ]),
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };

    const identityContext = {
      getByUserId: jest.fn().mockResolvedValue({ roleCode: 'WAITER' }),
    };

    const superAdminAccess = {
      verifySuperAdminAccess: jest
        .fn()
        .mockRejectedValue(new ForbiddenException('Super admin only')),
    };

    const service = new HelpVideosService(
      prisma as never,
      identityContext as never,
      superAdminAccess as never,
    );

    const waiterList = await service.listForStaff('user-waiter');
    expect(waiterList.isAdminView).toBe(false);
    expect(waiterList.items.map((x) => x.id)).toEqual(['v1']);

    await expect(
      service.create('user-waiter', {
        youtubeUrl: 'https://youtu.be/PT8nvBQWiBw',
        title: 'Blocked',
        targetRoles: ['WAITER'],
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});
