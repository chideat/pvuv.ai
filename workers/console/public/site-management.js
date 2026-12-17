/** Site list actions; all user-provided text is assigned with textContent/value. */
(function () {
  'use strict';
  const byId = id => document.getElementById(id);
  const t = text => window.PVI18N.t(text);
  let deleted = false;
  let records = new Map();
  let reload = async () => {};
  let deletingId = '';
  let deletePending = false;

  function header() {
    byId('sitesTitle').textContent = t(deleted ? 'Deleted sites' : 'Your sites');
    byId('btnDeleted').textContent = t(deleted ? 'Back to active sites' : 'Deleted sites');
    byId('btnDeleted').setAttribute('aria-pressed', String(deleted));
    byId('deletedHelp').hidden = !deleted;
  }
  function open(panel) {
    for (const id of ['addPanel', 'homePanel', 'editPanel', 'deletePanel']) byId(id).hidden = id !== panel;
    byId(panel).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function notice(message, cacheUpdated) {
    const el = byId('siteNotice');
    el.textContent = t(message) + (cacheUpdated === false ? ' ' + t('Saved, but collection settings are still updating. Please try again shortly.') : '');
    el.style.color = cacheUpdated === false ? 'var(--warn)' : 'var(--text-2)';
  }
  async function request(id, method, body, suffix = '') {
    const response = await fetch('/api/sites/' + encodeURIComponent(id) + suffix, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (response.status === 401) { location.href = '/login.html'; throw new Error(t('Please sign in again.')); }
    const result = await response.json();
    if (!response.ok) throw new Error(t(result.error || 'Request failed.'));
    return result;
  }
  function edit(site) {
    byId('siteEditId').value = site.site_id;
    byId('siteEditTimezone').value = site.timezone || 'UTC';
    byId('siteEditName').value = site.name;
    byId('siteEditDomains').value = JSON.parse(site.allowed_domains).join(', ');
    byId('siteEditError').textContent = '';
    open('editPanel');
    byId('siteEditName').focus({ preventScroll: true });
  }
  function remove(site) {
    deletingId = site.site_id;
    byId('siteDeleteId').textContent = site.site_id;
    byId('siteDeleteName').textContent = site.name;
    byId('siteDeleteInput').value = '';
    byId('siteDeleteError').textContent = '';
    byId('siteDeleteConfirm').disabled = true;
    open('deletePanel');
    byId('siteDeleteInput').focus({ preventScroll: true });
  }
  async function restore(site, button) {
    button.disabled = true;
    try {
      const result = await request(site.site_id, 'POST', { confirmation: site.site_id }, '/restore');
      notice('Site restored.', result.cache_updated);
      await reload();
    } catch (error) { notice(error.message); }
    finally { button.disabled = false; }
  }
  function action(label, name, id) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn' + (name === 'delete' ? ' site-delete' : '');
    button.textContent = t(label); button.dataset.siteAction = name; button.dataset.siteId = id;
    return button;
  }
  function render(sites) {
    records = new Map(sites.map(site => [site.site_id, site]));
    header();
    for (const card of byId('sites').querySelectorAll('.scard')) {
      const site = records.get(card.dataset.id);
      if (!site) continue;
      const controls = document.createElement('div');
      controls.className = 'scard-actions';
      if (site.status === 'deleted') {
        card.querySelector('.scard-link').removeAttribute('href');
        card.querySelector('.stats').remove();
        card.querySelector('[id^="hs-"]').textContent = t('Deleted');
        controls.append(action('Restore site', 'restore', site.site_id));
      } else controls.append(action('Edit site', 'edit', site.site_id), action('Delete site', 'delete', site.site_id));
      card.append(controls);
    }
  }
  function init(reloadSites) {
    reload = reloadSites;
    header();
    byId('btnDeleted').addEventListener('click', () => {
      deleted = !deleted;
      byId('editPanel').hidden = byId('deletePanel').hidden = true;
      header();
      reload().catch(error => notice(error.message));
    });
    byId('sites').addEventListener('click', event => {
      const button = event.target.closest('button[data-site-action]');
      if (!button || button.disabled) return;
      const site = records.get(button.dataset.siteId);
      if (!site) return;
      if (button.dataset.siteAction === 'edit') edit(site);
      if (button.dataset.siteAction === 'delete') remove(site);
      if (button.dataset.siteAction === 'restore') restore(site, button);
    });
    byId('siteEditForm').addEventListener('submit', async event => {
      event.preventDefault();
      const button = event.target.querySelector('button[type="submit"]');
      if (button.disabled) return;
      const id = byId('siteEditId').value;
      const body = { name: byId('siteEditName').value, domains: byId('siteEditDomains').value.split(/[,\n]/).map(s => s.trim()).filter(Boolean) };
      button.disabled = true; byId('siteEditError').textContent = '';
      try {
        const result = await request(id, 'PATCH', body);
        if (byId('siteEditId').value === id) byId('editPanel').hidden = true;
        notice('Site saved.', result.cache_updated);
        await reload();
      } catch (error) { byId('siteEditError').textContent = error.message; }
      finally { button.disabled = false; }
    });
    byId('siteDeleteInput').addEventListener('input', () => {
      byId('siteDeleteConfirm').disabled = deletePending || byId('siteDeleteInput').value !== deletingId;
    });
    byId('siteDeleteForm').addEventListener('submit', async event => {
      event.preventDefault();
      const id = deletingId;
      if (deletePending || byId('siteDeleteInput').value !== id) return;
      deletePending = true; byId('siteDeleteConfirm').disabled = true; byId('siteDeleteError').textContent = '';
      try {
        const result = await request(id, 'DELETE', { confirmation: id });
        if (deletingId === id) byId('deletePanel').hidden = true;
        notice('Site deleted. You can restore it from Deleted sites.', result.cache_updated);
        await reload();
      } catch (error) { byId('siteDeleteError').textContent = error.message; }
      finally { deletePending = false; byId('siteDeleteConfirm').disabled = byId('siteDeleteInput').value !== deletingId; }
    });
  }
  window.PVSiteManagement = { init, render, header, get deleted() { return deleted; }, activate() { deleted = false; header(); } };
})();
