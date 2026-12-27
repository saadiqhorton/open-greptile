import { expect, it } from 'vitest';
import { installInterruptHandler } from './interrupt.ts';

it('CLI-143 Ctrl+C exits with code 130 and only the first interrupt exits', () => {
  const codes: number[] = [];
  installInterruptHandler((code) => codes.push(code));
  process.emit('SIGINT');
  process.emit('SIGINT');
  expect(codes).toEqual([130]);
});
