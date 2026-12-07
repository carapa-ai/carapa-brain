import { describe, it, expect, spyOn } from 'bun:test';
import { dirname } from 'node:path';
import { uniqueTmpPath } from './atomic-tmp';

describe('uniqueTmpPath', () => {
  it('returns distinct names in the target directory when Date.now is constant', () => {
    const spy = spyOn(Date, 'now').mockReturnValue(1794983704924);
    try {
      const target = '/some/dir/queue.json';
      const a = uniqueTmpPath(target);
      const b = uniqueTmpPath(target);
      expect(a).not.toBe(b);
      expect(dirname(a)).toBe('/some/dir');
      expect(dirname(b)).toBe('/some/dir');
      expect(a.startsWith(`${target}.tmp.`)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
