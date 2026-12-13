'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { saveJson } = require('../../../.aiox-core/core/sdc');

function renameError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

describe('saveJson atomic rename retry (Windows EPERM hardening)', () => {
  let dir;
  let file;
  let waitSpy;
  const realRename = fs.renameSync;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdc-savejson-'));
    file = path.join(dir, 'state.json');
    // Backoff must be observed without real delays.
    waitSpy = jest.spyOn(Atomics, 'wait').mockImplementation(() => 0);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('succeeds after a transient EPERM rename failure', () => {
    const renameSpy = jest
      .spyOn(fs, 'renameSync')
      .mockImplementationOnce(() => {
        throw renameError('EPERM', 'locked by another process');
      })
      .mockImplementation((...args) => realRename(...args));

    saveJson(file, { storyId: 'T.RETRY' });

    expect(renameSpy).toHaveBeenCalledTimes(2);
    expect(waitSpy).toHaveBeenCalledTimes(1);
    expect(waitSpy).toHaveBeenLastCalledWith(expect.any(Int32Array), 0, 0, 25);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).storyId).toBe('T.RETRY');
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
  });

  it('gives up after 10 attempts on a persistent EPERM', () => {
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw renameError('EPERM', 'still locked');
    });

    expect(() => saveJson(file, { storyId: 'T.EXHAUST' })).toThrow(/still locked/);

    expect(renameSpy).toHaveBeenCalledTimes(10);
    // Backoff between attempts only: growing delays, none after the final attempt.
    expect(waitSpy.mock.calls.map((call) => call[3])).toEqual([
      25, 50, 75, 100, 125, 150, 175, 200, 225,
    ]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]); // temp file cleaned up
  });

  it('rejects non-retryable error codes immediately', () => {
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw renameError('EINVAL', 'invalid argument');
    });

    expect(() => saveJson(file, { storyId: 'T.BAD' })).toThrow(/invalid argument/);

    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(waitSpy).not.toHaveBeenCalled();
  });

  it('preserves the primary rename error when temp cleanup also fails', () => {
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw renameError('EPERM', 'primary rename failure');
    });
    jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw new Error('cleanup failed');
    });

    let caught;
    try {
      saveJson(file, { storyId: 'T.PRIMARY' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe('EPERM');
    expect(caught.message).toBe('primary rename failure');
  });
});
