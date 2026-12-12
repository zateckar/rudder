import { expect, test } from 'bun:test';
import { backgroundJobsEnabled } from './background-jobs';

test('background jobs are off under the dev server and on otherwise unless overridden', () => {
  expect(backgroundJobsEnabled(undefined, true)).toBe(false);
  expect(backgroundJobsEnabled('', true)).toBe(false);
  expect(backgroundJobsEnabled(undefined, false)).toBe(true);
  expect(backgroundJobsEnabled(' ON ', true)).toBe(true);
  expect(backgroundJobsEnabled('off', false)).toBe(false);
  expect(() => backgroundJobsEnabled('yes', false)).toThrow('RUDDER_BACKGROUND_JOBS');
});
