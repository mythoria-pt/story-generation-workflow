import { describe, it, expect, beforeEach, jest } from '@jest/globals';

jest.mock('@/config/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('@/db/workflows-db', () => ({
  getWorkflowsDatabase: jest.fn(),
  storyGenerationRuns: {},
  storyGenerationSteps: {},
}));

import { RunStoryConflictError, RunsService } from '../services/runs';
import { getWorkflowsDatabase } from '@/db/workflows-db';
import { logger } from '@/config/logger';

describe('RunsService', () => {
  let service: RunsService;
  let mockDb: any;

  beforeEach(() => {
    mockDb = {
      insert: jest.fn(),
      select: jest.fn(),
      update: jest.fn(),
    };
    (getWorkflowsDatabase as jest.Mock).mockReturnValue(mockDb);
    service = new RunsService();
    jest.clearAllMocks();
  });

  it('creates a run', async () => {
    const returningMock = jest
      .fn()
      .mockResolvedValue([{ runId: 'r1', storyId: 's1', status: 'queued' }]);
    mockDb.insert.mockReturnValue({
      values: jest.fn().mockReturnValue({ returning: returningMock }),
    });

    const result = await service.createRun('s1', 'r1', 'exec1');

    expect(result.runId).toBe('r1');
    expect(mockDb.insert).toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalled();
  });

  it('returns existing run in createOrGetRun', async () => {
    const existing = { runId: 'r1', storyId: 's1', status: 'queued' };
    const spy = jest.spyOn(service, 'getRun').mockResolvedValue(existing as any);

    const result = await service.createOrGetRun('s1', 'r1');

    expect(result).toBe(existing);
    expect(spy).toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('reserves a self-print run only once before workflow execution', async () => {
    const returning = jest
      .fn()
      .mockResolvedValueOnce([{ runId: 'r1', storyId: 's1', status: 'queued' }])
      .mockResolvedValueOnce([]);
    mockDb.insert.mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoNothing: jest.fn().mockReturnValue({ returning }),
      }),
    });
    jest
      .spyOn(service, 'getRun')
      .mockResolvedValue({ runId: 'r1', storyId: 's1', status: 'queued' } as any);

    await expect(service.reserveRun('s1', 'r1')).resolves.toMatchObject({ reserved: true });
    await expect(service.reserveRun('s1', 'r1')).resolves.toMatchObject({ reserved: false });
  });

  it('allows only the first workflow to claim a run', async () => {
    const returning = jest
      .fn()
      .mockResolvedValueOnce([{ runId: 'r1', storyId: 's1', status: 'running' }])
      .mockResolvedValueOnce([]);
    const onConflictDoUpdate = jest.fn().mockReturnValue({ returning });
    mockDb.insert.mockReturnValue({
      values: jest.fn().mockReturnValue({ onConflictDoUpdate }),
    });
    jest
      .spyOn(service, 'getRun')
      .mockResolvedValue({ runId: 'r1', storyId: 's1', status: 'running' } as any);

    await expect(service.claimRun('s1', 'r1')).resolves.toMatchObject({ claimed: true });
    await expect(service.claimRun('s1', 'r1')).resolves.toMatchObject({ claimed: false });
    expect(onConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: expect.objectContaining({
          status: 'running',
          currentStep: 'generate_outline',
        }),
        setWhere: expect.anything(),
      }),
    );
  });

  it('rejects a run id already associated with another story', async () => {
    mockDb.insert.mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoUpdate: jest
          .fn()
          .mockReturnValue({ returning: jest.fn().mockResolvedValue([]) }),
      }),
    });
    jest
      .spyOn(service, 'getRun')
      .mockResolvedValue({ runId: 'r1', storyId: 'different', status: 'running' } as any);

    await expect(service.claimRun('s1', 'r1')).rejects.toBeInstanceOf(RunStoryConflictError);
  });

  it('updates run status transitions', async () => {
    const getRunSpy = jest
      .spyOn(service, 'getRun')
      .mockResolvedValue({ runId: 'r1', storyId: 's1', metadata: {} } as any);
    const returningMock = jest
      .fn()
      .mockResolvedValue([{ runId: 'r1', status: 'running', currentStep: null }]);
    const whereMock = jest.fn().mockReturnValue({ returning: returningMock });
    const setMock = jest.fn().mockReturnValue({ where: whereMock });
    mockDb.update.mockReturnValue({ set: setMock });

    const result = await service.updateRun('r1', { status: 'running' });

    expect(setMock.mock.calls[0][0].startedAt).toBeDefined();
    expect(result.status).toBe('running');

    returningMock.mockResolvedValue([{ runId: 'r1', status: 'completed', currentStep: null }]);
    await service.updateRun('r1', { status: 'completed' });
    expect(setMock.mock.calls[1][0].endedAt).toBeDefined();
    getRunSpy.mockRestore();
  });

  it('keeps the completion position stable on repeated completion updates', async () => {
    const endedAt = '2026-10-30T12:00:00.000Z';
    jest
      .spyOn(service, 'getRun')
      .mockResolvedValue({ runId: 'r1', storyId: 's1', status: 'completed', endedAt } as any);
    const setMock = jest.fn().mockReturnValue({
      where: jest
        .fn()
        .mockReturnValue({ returning: jest.fn().mockResolvedValue([{ runId: 'r1' }]) }),
    });
    mockDb.update.mockReturnValue({ set: setMock });
    await service.updateRun('r1', { status: 'completed' });
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ endedAt }));
  });

  it('keeps a completed run when an older progress or failure callback arrives', async () => {
    const finished = {
      runId: 'r1',
      storyId: 's1',
      status: 'completed',
      endedAt: '2026-10-30T12:00:00.000Z',
    };
    jest.spyOn(service, 'getRun').mockResolvedValue(finished as any);

    await expect(service.updateRun('r1', { status: 'running' })).resolves.toBe(finished);
    await expect(service.updateRun('r1', { status: 'failed' })).resolves.toBe(finished);
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('writes audiobook output under the run lock and ignores subsequent callbacks', async () => {
    const running = { runId: 'r1', storyId: 's1', status: 'running' };
    const completed = { ...running, status: 'completed', endedAt: '2026-10-30T12:00:00.000Z' };
    const lock = jest.fn().mockImplementationOnce(async () => [running]);
    lock.mockImplementation(async () => [completed]);
    const persistStory = jest.fn(async () => {});
    const write = jest.fn(() => {
      expect(persistStory).toHaveBeenCalledTimes(1);
      return { set: () => ({ where: () => ({ returning: async () => [completed] }) }) };
    });
    mockDb.transaction = async (callback: (tx: object) => Promise<unknown>) =>
      callback({
        select: () => ({ from: () => ({ where: () => ({ for: lock }) }) }),
        update: write,
      });

    await expect(
      service.updateAudiobookRun('r1', 's1', { status: 'completed' }, persistStory),
    ).resolves.toEqual(completed);
    await expect(
      service.updateAudiobookRun('r1', 's1', { status: 'failed' }, persistStory),
    ).resolves.toEqual(completed);
    await expect(
      service.updateAudiobookRun('r1', 'different', { status: 'running' }, persistStory),
    ).resolves.toBeNull();
    expect(lock).toHaveBeenCalledWith('update');
    expect(write).toHaveBeenCalledTimes(1);
    expect(persistStory).toHaveBeenCalledTimes(1);
  });

  it('persists a deterministic failure classification for terminal failures', async () => {
    jest.spyOn(service, 'getRun').mockResolvedValue({
      runId: 'r1',
      storyId: 's1',
      currentStep: 'persist_chapter_image',
      metadata: {},
    } as any);
    const returningMock = jest.fn().mockResolvedValue([
      {
        runId: 'r1',
        status: 'failed',
        failureStage: 'persist_chapter_image',
        failureCode: 'chapter_persistence_race',
      },
    ]);
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({ returning: returningMock }),
    });
    mockDb.update.mockReturnValue({ set: setMock });

    await service.updateRun('r1', {
      status: 'failed',
      errorMessage: 'CHAPTER_NOT_PERSISTED',
    });

    expect(setMock).toHaveBeenCalledWith(
      expect.objectContaining({
        failureStage: 'persist_chapter_image',
        failureCode: 'chapter_persistence_race',
      }),
    );
  });

  it('retrieves run and steps', async () => {
    mockDb.select
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([{ runId: 'r1', storyId: 's1' }]),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([{ stepName: 's', status: 'completed' }]),
        }),
      })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([{ stepName: 'a', status: 'completed' }]),
        }),
      });

    const run = await service.getRun('r1');
    expect(run?.storyId).toBe('s1');

    const steps = await service.getRunSteps('r1');
    expect(steps).toHaveLength(1);

    const step = await service.getStepResult('r1', 'a');
    expect(step?.stepName).toBe('a');
  });
});
