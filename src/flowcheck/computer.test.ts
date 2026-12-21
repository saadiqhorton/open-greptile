import { describe, expect, it } from 'vitest';
import type { FlowStep } from './types.ts';
import { isDesktopStep, screenshotArgs, xdotoolArgs } from './computer.ts';

const click = (x: number, y: number): FlowStep => ({ kind: 'desktop_click', x, y });
const type = (text: string): FlowStep => ({ kind: 'desktop_type', text });
const key = (keys: string): FlowStep => ({ kind: 'desktop_key', keys });

describe('isDesktopStep', () => {
  it('is true for the three desktop kinds', () => {
    expect(isDesktopStep(click(1, 2))).toBe(true);
    expect(isDesktopStep(type('a'))).toBe(true);
    expect(isDesktopStep(key('Return'))).toBe(true);
  });

  it('is false for browser and shared step kinds', () => {
    const others: FlowStep[] = [
      { kind: 'goto', path: '/' },
      { kind: 'click', text: 'Save' },
      { kind: 'fill', value: 'x' },
      { kind: 'expect_text', text: 'x' },
      { kind: 'expect_url', pattern: '/x' },
      { kind: 'wait_ms', ms: 10 },
      { kind: 'screenshot', name: 'x' },
      { kind: 'caption', text: 'x' },
    ];
    for (const step of others) {
      expect(isDesktopStep(step)).toBe(false);
    }
  });
});

describe('xdotoolArgs', () => {
  it('builds exact argv for desktop_click', () => {
    expect(xdotoolArgs(click(640, 480))).toEqual([
      'mousemove',
      '--sync',
      '640',
      '480',
      'click',
      '1',
    ]);
  });

  it('accepts the coordinate bounds', () => {
    expect(xdotoolArgs(click(0, 0))).toEqual(['mousemove', '--sync', '0', '0', 'click', '1']);
    expect(xdotoolArgs(click(7680, 4320))).toEqual([
      'mousemove',
      '--sync',
      '7680',
      '4320',
      'click',
      '1',
    ]);
  });

  it('rejects out-of-range or non-integer coordinates', () => {
    expect(() => xdotoolArgs(click(-1, 0))).toThrow('invalid desktop_click x coordinate');
    expect(() => xdotoolArgs(click(7681, 0))).toThrow('invalid desktop_click x coordinate');
    expect(() => xdotoolArgs(click(0, -1))).toThrow('invalid desktop_click y coordinate');
    expect(() => xdotoolArgs(click(0, 4321))).toThrow('invalid desktop_click y coordinate');
    expect(() => xdotoolArgs(click(1.5, 0))).toThrow('invalid desktop_click x coordinate');
    expect(() => xdotoolArgs(click(0, Number.NaN))).toThrow('invalid desktop_click y coordinate');
    expect(() => xdotoolArgs(click(Number.POSITIVE_INFINITY, 0))).toThrow(
      'invalid desktop_click x coordinate',
    );
  });

  it('builds exact argv for desktop_type, with -- before the text', () => {
    expect(xdotoolArgs(type('--help'))).toEqual(['type', '--delay', '40', '--', '--help']);
  });

  it('accepts text of 1 and 500 characters', () => {
    expect(xdotoolArgs(type('a'))).toEqual(['type', '--delay', '40', '--', 'a']);
    const long = 'b'.repeat(500);
    expect(xdotoolArgs(type(long))).toEqual(['type', '--delay', '40', '--', long]);
  });

  it('rejects empty text, text over 500 characters, and text containing NUL', () => {
    expect(() => xdotoolArgs(type(''))).toThrow('invalid desktop_type text');
    expect(() => xdotoolArgs(type('c'.repeat(501)))).toThrow('invalid desktop_type text');
    expect(() => xdotoolArgs(type('ab\u0000cd'))).toThrow('invalid desktop_type text');
  });

  it('builds exact argv for desktop_key, with -- before the keys', () => {
    expect(xdotoolArgs(key('ctrl+shift+t'))).toEqual(['key', '--', 'ctrl+shift+t']);
    expect(xdotoolArgs(key('Return'))).toEqual(['key', '--', 'Return']);
    expect(xdotoolArgs(key('alt Tab'))).toEqual(['key', '--', 'alt Tab']);
  });

  it('rejects keys containing ";" and other disallowed characters', () => {
    expect(() => xdotoolArgs(key('ctrl+c; rm -rf /'))).toThrow('invalid desktop_key keys');
    expect(() => xdotoolArgs(key('a;b'))).toThrow('invalid desktop_key keys');
    expect(() => xdotoolArgs(key('a$b'))).toThrow('invalid desktop_key keys');
  });

  it('rejects empty keys and keys over 60 characters', () => {
    expect(() => xdotoolArgs(key(''))).toThrow('invalid desktop_key keys');
    expect(() => xdotoolArgs(key('a'.repeat(61)))).toThrow('invalid desktop_key keys');
    expect(xdotoolArgs(key('a'.repeat(60)))).toEqual(['key', '--', 'a'.repeat(60)]);
  });

  it('throws for a non-desktop step', () => {
    expect(() => xdotoolArgs({ kind: 'goto', path: '/' })).toThrow('not a desktop step');
    expect(() => xdotoolArgs({ kind: 'screenshot', name: 'x' })).toThrow('not a desktop step');
  });
});

describe('screenshotArgs', () => {
  it('builds exact argv for an absolute .png path', () => {
    expect(screenshotArgs('/evidence/home-1.png')).toEqual([
      '-window',
      'root',
      '/evidence/home-1.png',
    ]);
  });

  it('rejects a relative path', () => {
    expect(() => screenshotArgs('evidence/home.png')).toThrow('invalid screenshot path');
  });

  it('rejects a path that does not end in .png', () => {
    expect(() => screenshotArgs('/evidence/home.jpg')).toThrow('invalid screenshot path');
    expect(() => screenshotArgs('/evidence/home')).toThrow('invalid screenshot path');
  });

  it('rejects whitespace and NUL in the path', () => {
    expect(() => screenshotArgs('/evidence/my shot.png')).toThrow('invalid screenshot path');
    expect(() => screenshotArgs('/evidence/a\tb.png')).toThrow('invalid screenshot path');
    expect(() => screenshotArgs('/evidence/a\u0000b.png')).toThrow('invalid screenshot path');
  });
});
