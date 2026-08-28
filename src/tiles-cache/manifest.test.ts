import { describe, expect, it } from 'vitest';
import { inferLevel, parseLevels } from './manifest';

describe('preload manifest level rules', () => {
  it('parses configured levels without hard-coding the group', () => {
    expect(parseLevels('L24-L23')).toEqual([23, 24]);
    expect(parseLevels('L23')).toEqual([23]);
  });

  it('infers level only from a stable filename/path token', () => {
    expect(inferLevel('BlockAB/BlockAB_L23_001.b3dm')).toBe(23);
    expect(inferLevel('BlockAB/BlockAB_L24_001.b3dm')).toBe(24);
    expect(inferLevel('BlockAB/tileset.json')).toBeNull();
  });

  it('rejects an unconfigured or malformed group', () => {
    expect(() => parseLevels('all')).toThrow();
    expect(() => parseLevels('L23/foo')).toThrow();
  });
});
