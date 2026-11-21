(() => {
  const repository = 'LCEReborn-Live/LCEReborn';
  const releasesUrl = `https://github.com/${repository}/releases`;
  const news = document.getElementById('news');
  if (!news) return;

  function description(body) {
    const text = (typeof body === 'string' ? body : '')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/<!--[^]*?-->/g, '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !/^(?:#{1,6}\s|[-*_]{3,}$)/.test(line))
      .map(line => line.replace(/^[-*+]\s+/, '')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/<[^>]*>/g, '')
        .replace(/\*\*|__|`/g, ''))
      .join(' ')
      .trim();
    if (text.length <= 240) return text;
    const boundary = text.lastIndexOf(' ', 240);
    return text.slice(0, boundary > 0 ? boundary : 240) + '…';
  }

  async function updateReleases() {
    const list = document.getElementById('news-release-list');
    const status = document.getElementById('news-release-status');
    try {
      const response = await fetch(`https://api.github.com/repos/${repository}/releases?per_page=6`, {
        signal: AbortSignal.timeout(7000),
      });
      if (!response.ok) throw new Error('GitHub releases unavailable');
      const data = await response.json();
      const releases = data.filter(release => release && !release.draft && typeof release.tag_name === 'string' && release.tag_name)
        .sort((left, right) => new Date(right.published_at) - new Date(left.published_at))
        .slice(0, 4);
      if (!releases.length) {
        status.textContent = 'No releases published yet.';
        return;
      }

      for (const release of releases) {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = `${releasesUrl}/tag/${encodeURIComponent(release.tag_name)}`;
        link.textContent = release.tag_name;
        const notes = document.createElement('p');
        notes.textContent = description(release.body) || 'No description provided.';
        item.append(link, notes);
        list.append(item);
      }
      list.hidden = false;
      status.hidden = true;
    } catch {
      status.textContent = 'Could not load releases.';
    }
  }

  fetch('/plugins/template/news.html')
    .then(response => {
      if (!response.ok) throw new Error('News template unavailable');
      return response.text();
    })
    .then(html => {
      news.innerHTML = html;
      return updateReleases();
    })
    .catch(() => { news.textContent = 'Could not load news.'; });
})();
