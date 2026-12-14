// The Companion app downloads on the patcher page: the newest release of the repository named in
// <div class="wrap" data-repo="owner/name">, read from GitHub's API (no token needed, public repo).
// One card per system, the visitor's own system highlighted. Pre-releases count: the beta is one.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const repo = document.querySelector('[data-repo]').dataset.repo;
  const box = $('apps'), status = $('appStatus');
  const page = `https://github.com/${repo}`;

  const links = $('repoLinks');
  links.innerHTML = ` <a href="${page}/issues/new/choose">Report a problem</a> · <a href="${page}">Source and changelog</a>`;

  const ua = navigator.userAgent;
  const mine = /Windows/i.test(ua) ? 'windows' : /Mac OS X|Macintosh/i.test(ua) ? 'mac' : /Linux|X11/i.test(ua) ? 'linux' : '';

  // which files of a release go on which card, best first
  const SYSTEMS = [
    { id: 'mac', title: 'macOS', note: 'Apple Silicon and Intel, macOS 11 or later.',
      files: [[/\.dmg$/i, 'Download .dmg']] },
    { id: 'windows', title: 'Windows', note: 'Windows 10 or 11, 64-bit.',
      files: [[/setup\.exe$/i, 'Download installer'], [/\.msi$/i, '.msi']] },
    { id: 'linux', title: 'Linux', note: '64-bit. AppImage runs anywhere; .deb for Debian / Ubuntu.',
      files: [[/\.AppImage$/i, 'Download AppImage'], [/\.deb$/i, '.deb'], [/\.rpm$/i, '.rpm']] },
  ];

  function render(rel) {
    box.textContent = '';
    for (const sys of SYSTEMS) {
      const card = document.createElement('div');
      card.className = 'app' + (sys.id === mine ? ' mine' : '');
      const title = document.createElement('b');
      title.textContent = sys.title + (sys.id === mine ? ' (this computer)' : '');
      const files = document.createElement('div');
      files.className = 'files';
      for (const [re, label] of sys.files) {
        const asset = rel.assets.find((a) => re.test(a.name));
        if (!asset) continue;
        const a = document.createElement('a');
        a.className = files.childElementCount ? 'btn ghost' : 'btn';
        a.href = asset.browser_download_url;
        a.textContent = label;
        a.title = `${asset.name}, ${(asset.size / 1048576).toFixed(1)} MB`;
        files.append(a);
      }
      const note = document.createElement('small');
      note.textContent = files.childElementCount ? sys.note : 'Not in this release yet.';
      card.append(title, files, note);
      box.append(card);
    }
    status.className = 'status';
    status.innerHTML = '';
    const when = rel.published_at ? new Date(rel.published_at).toISOString().slice(0, 10) : '';
    const a = document.createElement('a');
    a.href = rel.html_url; a.textContent = rel.name || rel.tag_name;
    status.append('From ', a, when ? `, ${when}.` : '.');
  }

  fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, { headers: { Accept: 'application/vnd.github+json' } })
    .then((r) => { if (!r.ok) throw new Error(`GitHub answered ${r.status}`); return r.json(); })
    .then((list) => {
      const rel = list.find((r) => !r.draft && r.assets && r.assets.length);
      if (!rel) throw new Error('no release with the app yet');
      render(rel);
    })
    .catch((e) => {
      box.innerHTML = '';
      status.className = 'status';
      status.innerHTML = '';
      const a = document.createElement('a');
      a.href = `${page}/releases`; a.textContent = 'the releases page';
      status.append(`Couldn't list the downloads (${e.message}). Get the app from `, a, '.');
    });
})();
