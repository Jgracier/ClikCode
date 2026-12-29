import { expect, it } from 'vitest';
import { controlUrls, pageCard } from './browser-pages.js';
import type { DeskInfo } from './handoff-desk-store.js';

const desk: DeskInfo = { pid: 1, host: '100.70.1.2', port: 47811, hosts: ['100.70.1.2', '127.0.0.1'] };

it('names a page by its title, then its name, then its host', () => {
  expect(pageCard({ n: 1, id: 'abc', title: 'Inbox', url: 'https://mail.example/in' })).toMatchObject({ title: 'Inbox', host: 'mail.example' });
  expect(pageCard({ n: 2, id: 'def', name: 'signup', url: 'https://accounts.example/login' }).title).toBe('signup');
  expect(pageCard({ n: 3, id: 'ghi', url: 'https://drive.google.com/start' })).toMatchObject({ title: 'drive.google.com', host: 'drive.google.com' });
});

it('gives the phone this computer\'s address and another device the tailnet address', () => {
  const urls = controlUrls(desk, 'local-ticket-local-ticket-local-ticket-12', 'shared-ticket-shared-ticket-shared-tick');
  expect(urls.local).toBe('http://127.0.0.1:47811/local-ticket-local-ticket-local-ticket-12/');
  expect(urls.shared).toBe('http://100.70.1.2:47811/shared-ticket-shared-ticket-shared-tick/');
});

it('leaves the shared link out when the only address is this computer', () => {
  const loop: DeskInfo = { pid: 1, host: '127.0.0.1', port: 47811, hosts: ['127.0.0.1'] };
  expect(controlUrls(loop, 'local-ticket-local-ticket-local-ticket-12', 'shared-ticket-shared-ticket-shared-tick')).toEqual({
    local: 'http://127.0.0.1:47811/local-ticket-local-ticket-local-ticket-12/',
  });
});
