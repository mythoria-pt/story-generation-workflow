import { describe, expect, it } from '@jest/globals';
import { parse } from 'node-html-parser';
import { PrintService } from '@/services/print.js';

const story = {
  title: 'The Ocean',
  createdAt: new Date('2026-03-11T12:00:00.000Z'),
  targetAudience: 'adult_18+',
  chapters: [
    {
      title: 'Chapter 1: At Sea',
      content: [
        '<p class="mb-2" style="text-align: start;"><strong>Out to sea</strong><br><em>we went.</em></p>',
        '<p align="right" style="TEXT-ALIGN: right !important; color: navy; text-align-last: right; white-space: pre-wrap;">The  waves rose.</p>',
        '<h2 style="text-align: center;">At dusk</h2>',
        '<p><a href="https://example.com">A light</a> appeared.</p>',
      ].join(''),
    },
  ],
};

describe('print interior chapter paragraphs', () => {
  it.each([
    ['standard', () => new PrintService()],
    ['paid order proof', () => new PrintService('paperback', async () => undefined)],
  ])('enforces justified body text in the %s interior', (_path, createPrintService) => {
    const print = createPrintService();
    const html = print.generateInteriorHTML(story, print.calculateDimensions(24));
    const chapter = parse(html).querySelector('.chapter-content');
    const paragraphs = chapter?.querySelectorAll('p');

    expect(html).toMatch(/\.chapter-content p\s*\{[^}]*text-align: justify !important;/);
    expect(paragraphs?.[0].getAttribute('class')).toBe('mb-2');
    expect(paragraphs?.[0].hasAttribute('style')).toBe(false);
    expect(paragraphs?.[0].innerHTML).toBe('<strong>Out to sea</strong><br><em>we went.</em>');
    expect(paragraphs?.[1].hasAttribute('align')).toBe(false);
    expect(paragraphs?.[1].getAttribute('style')).toBe('color: navy; white-space: pre-wrap;');
    expect(paragraphs?.[1].textContent).toBe('The  waves rose.');
    expect(chapter?.querySelector('h2')?.getAttribute('style')).toBe('text-align: center;');
    expect(paragraphs?.[2].innerHTML).toBe('<a href="https://example.com">A light</a> appeared.');
  });
});
