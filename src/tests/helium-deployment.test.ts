import { expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

it.each(['cloudbuild.yaml', 'cloudbuild.biographer.yaml'])(
  'sets Helium defaults on the deployed service in %s',
  (path) => {
    const build = parse(readFileSync(path, 'utf8'));
    const args: string[] = build.steps.find(
      (step: { entrypoint?: string }) => step.entrypoint === 'gcloud',
    ).args;
    const index = args.findIndex((arg) => /^--(?:update|set)-env-vars(=|$)/.test(arg));
    expect(index).toBeGreaterThanOrEqual(0);
    const variables = args[index].includes('=')
      ? args[index].slice(args[index].indexOf('=') + 1)
      : args[index + 1];
    const resolved = variables?.replace(/\$\{(_\w+)\}/g, (_, key) => build.substitutions[key]);
    expect(resolved?.split(',')).toEqual(
      expect.arrayContaining([
        'GOOGLE_GENAI_MODEL=gemini-helium',
        'GOOGLE_GENAI_THINKING_LEVEL=high',
        'GOOGLE_GENAI_API_VERSION=v1beta',
        'TTS_DIRECTION_MODEL=gemini-helium',
      ]),
    );
  },
);
