import { describe, it, expect } from 'vitest';
import { sanitizeHtmlToFragment } from '../render/dom';

describe('sanitizeHtmlToFragment', () => {
  it('removes <script> tags and on* attributes', () => {
    const frag = sanitizeHtmlToFragment('<div><script>alert(1)</script><p onclick="doIt()">hello</p></div>');
    const container = document.createElement('div');
    container.appendChild(frag.cloneNode(true));
    expect(container.querySelector('script')).toBeNull();
    const p = container.querySelector('p');
    expect(p).not.toBeNull();
    expect(p?.getAttribute('onclick')).toBeNull();
  });

  it('sanitizes javascript: href and keeps safe links', () => {
    const frag = sanitizeHtmlToFragment('<a href="javascript:alert(1)">bad</a><a href="https://example.com">ok</a>');
    const container = document.createElement('div');
    container.appendChild(frag.cloneNode(true));
    const bad = container.querySelector('a[href]');
    // The first link should no longer have a javascript: href
    expect(bad?.getAttribute('href')?.startsWith('javascript:')).not.toBe(true);
    const ok = Array.from(container.querySelectorAll('a')).find(a => a.getAttribute('href') === 'https://example.com');
    expect(ok).not.toBeUndefined();
  });

  it('AC-1: strips obfuscated javascript:, vbscript:, data: URIs, <script> and on* handlers', () => {
    const payload = [
      '<script>alert(1)</script>',
      '<p onclick="evil()">text</p>',
      '<a href="java\tscript:alert(1)">tab-js</a>',
      '<a href="vbscript:msgbox(1)">vbs</a>',
      '<img src="data:text/html,<script>alert(1)</script>" alt="x" />',
    ].join('');
    const frag = sanitizeHtmlToFragment(payload);
    const container = document.createElement('div');
    container.appendChild(frag.cloneNode(true));

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('p')?.getAttribute('onclick')).toBeNull();
    for (const el of Array.from(container.querySelectorAll('[href], [src]'))) {
      const val = (el.getAttribute('href') || el.getAttribute('src') || '').toLowerCase();
      expect(val.startsWith('javascript:')).toBe(false);
      expect(val.startsWith('vbscript:')).toBe(false);
      expect(val.startsWith('data:')).toBe(false);
    }
  });

  it('AC-2: preserves safe markup and https:, mailto:, and anchor links', () => {
    const frag = sanitizeHtmlToFragment(
      '<p><strong>Texto</strong></p><a href="https://example.com">web</a><a href="mailto:a@b.com">mail</a><a href="#secao">sec</a>',
    );
    const container = document.createElement('div');
    container.appendChild(frag.cloneNode(true));

    expect(container.querySelector('p strong')?.textContent).toBe('Texto');
    const hrefs = Array.from(container.querySelectorAll('a')).map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.com', 'mailto:a@b.com', '#secao']);
  });

  it('AC-4: mantém sanitização ativa após tipagem estrita da criação de DOMPurify', () => {
    const frag = sanitizeHtmlToFragment(
      '<div><script>window.__xss=1</script><a href="javascript:void(0)">x</a><strong>Seguro</strong></div>',
    );
    const container = document.createElement('div');
    container.appendChild(frag.cloneNode(true));

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a')?.getAttribute('href')).toBeNull();
    expect(container.querySelector('strong')?.textContent).toBe('Seguro');
  });
});
