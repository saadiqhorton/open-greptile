import { isAbsolute } from 'node:path';
import type { FlowStep } from './types.ts';

const MAX_X = 7680;
const MAX_Y = 4320;
const MAX_TEXT = 500;
const KEYS_PATTERN = /^[A-Za-z0-9+_ -]{1,60}$/;
const WHITESPACE_OR_NUL = /[\s\u0000]/;

export function isDesktopStep(step: FlowStep): boolean {
  return step.kind === 'desktop_click' || step.kind === 'desktop_type' || step.kind === 'desktop_key';
}

export function xdotoolArgs(step: FlowStep): string[] {
  switch (step.kind) {
    case 'desktop_click':
      return [
        'mousemove',
        '--sync',
        String(checkCoordinate(step.x, MAX_X, 'x')),
        String(checkCoordinate(step.y, MAX_Y, 'y')),
        'click',
        '1',
      ];
    case 'desktop_type':
      return ['type', '--delay', '40', '--', checkText(step.text)];
    case 'desktop_key':
      return ['key', '--', checkKeys(step.keys)];
    default:
      throw new Error('not a desktop step');
  }
}

export function screenshotArgs(outputPath: string): string[] {
  if (
    typeof outputPath !== 'string' ||
    !isAbsolute(outputPath) ||
    !outputPath.endsWith('.png') ||
    WHITESPACE_OR_NUL.test(outputPath)
  ) {
    throw new Error('invalid screenshot path');
  }
  return ['-window', 'root', outputPath];
}

function checkCoordinate(value: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`invalid desktop_click ${name} coordinate`);
  }
  return value;
}

function checkText(text: string): string {
  if (typeof text !== 'string' || text.length < 1 || text.length > MAX_TEXT || text.includes('\u0000')) {
    throw new Error('invalid desktop_type text');
  }
  return text;
}

function checkKeys(keys: string): string {
  if (typeof keys !== 'string' || !KEYS_PATTERN.test(keys)) {
    throw new Error('invalid desktop_key keys');
  }
  return keys;
}
