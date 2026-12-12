import { describe, expect, it } from '@jest/globals';
import { PromptService } from '@/services/prompt.js';
import {
  PREMIUM_EMBEDDED_LETTERING_EDITION,
  mixedGeneratedPremiumBoard,
  narrativeText,
  premiumPageRenderMode,
  typesetNarration,
} from '@/services/premium-book-contract.js';
import {
  buildPremiumStoryboardPrompt,
  premiumPictureBookArtDirection,
} from '@/services/premium-book-storyboard.js';

const examples = [
  ['en-US', 'The Rainy-Day Parade', 'paper collage'],
  ['pt-PT', 'O Caracol e a Poça', 'fotografia'],
  ['es-ES', '¿Dónde está mi cometa?', 'acuarela'],
  ['fr-FR', 'L’Île aux étoiles', 'fusain'],
  ['de-DE', 'Fünf Füchse im Schnee', 'Fotorealismus'],
] as const;

describe('mixed spread vocabulary', () => {
  const schema = mixedGeneratedPremiumBoard.shape.spreads.element;
  const passage = {
    composition: 'illustration_facing_text',
    textLayout: 'left_only',
    action: 'A gull watches the harbour.',
    rationale: 'Read the letter before seeing its sender.',
    leftText: '«Olá, avó!»\n\nO vento trouxe uma carta.',
    rightText: '',
    leftBrief: '',
    rightBrief: 'A gull carries an envelope.',
    leftDescription: '',
    rightDescription: 'Uma gaivota leva uma carta.',
  };
  it('keeps longer passages and embedded lines in their assigned page roles', () => {
    expect(schema.safeParse(passage).success).toBe(true);
    expect(premiumPageRenderMode('illustration_facing_text', 'left_only', 'left')).toBe('typeset');
    expect(schema.safeParse({ ...passage, rightText: 'Outra vez.' }).success).toBe(false);
    expect(
      schema.safeParse({
        ...passage,
        composition: 'paired_illustrations',
        leftBrief: 'The wind picks up.',
      }).success,
    ).toBe(false);
    expect(schema.safeParse({ ...passage, textLayout: 'both_pages' }).success).toBe(false);
  });
  it('permits two silent illustrated beats with two briefs and two descriptions', () => {
    const pair = {
      ...passage,
      composition: 'paired_illustrations',
      textLayout: 'wordless',
      leftText: '',
      leftBrief: 'A red mitten falls.',
      leftDescription: 'Uma luva vermelha cai.',
    };
    expect(schema.safeParse(pair).success).toBe(true);
    expect(schema.safeParse({ ...pair, rightBrief: '' }).success).toBe(false);
    expect(schema.safeParse({ ...pair, rightDescription: '' }).success).toBe(false);
  });

  it('keeps the 110-character illustrated limit and the separate 420-character prose limit', () => {
    const illustrated = `${'Avó, '.repeat(21)}sim!?`;
    const prose = `${'Avó, '.repeat(83)}sim!?`;
    expect(illustrated).toHaveLength(110);
    expect(narrativeText.safeParse(illustrated).success).toBe(true);
    expect(narrativeText.safeParse(`${illustrated}!`).success).toBe(false);
    expect(prose).toHaveLength(420);
    expect(typesetNarration.safeParse(prose).success).toBe(true);
    expect(typesetNarration.safeParse(`${prose}!`).success).toBe(false);
  });
});

describe.each(['children_0-2', 'children_3-6'] as const)('new picture books for %s', (audience) => {
  it.each(examples)('preserves the language and visual brief for %s', (locale, title, style) => {
    const book = { audience, opening: { locale, title }, direction: style, characters: '' };
    const prompt = buildPremiumStoryboardPrompt({
      ...book,
      editionLayout: PREMIUM_EMBEDDED_LETTERING_EDITION,
    });
    expect(prompt).toContain(`Write all narrative text in ${locale}.`);
    expect(prompt).toContain(premiumPictureBookArtDirection);
    expect(prompt).toContain(audience === 'children_0-2' ? 'a toddler' : 'a preschooler');
    expect(prompt).toContain('right_only');
    expect(prompt).toContain('both_pages');
    expect(JSON.parse(prompt.slice(prompt.lastIndexOf('\n\n') + 2))).toMatchObject({
      title,
      creativeDirection: style,
    });
    expect(buildPremiumStoryboardPrompt(book)).not.toContain(premiumPictureBookArtDirection);
  });
});

it('carries the frozen Pixar style into the visual guide and scene briefs', async () => {
  const { style } = await PromptService.getImageStylePrompt('pixar_style');
  const book = {
    audience: 'children_3-6' as const,
    opening: { locale: 'pt-PT', title: 'Bea e o Macaco no Nariz' },
    direction: '{"graphicalStyle":"pixar_style"}',
    characters: 'Rui',
    editionLayout: PREMIUM_EMBEDDED_LETTERING_EDITION,
  };
  const prompt = buildPremiumStoryboardPrompt({ ...book, illustrationStyle: style });

  expect(style).toContain('cartoonish');
  expect(prompt).toContain(
    `Carry this illustration style through the visual guide and scene briefs: ${style}`,
  );
  expect(buildPremiumStoryboardPrompt(book)).not.toContain('sculpted locks of hair');
});
