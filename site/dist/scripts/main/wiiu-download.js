(() => {
  const link = document.getElementById('wiiu-download');
  if (!link) return;

  const release = new URL(link.href);
  const [owner, repo, , , tag] = release.pathname.slice(1).split('/');
  const assetName = `LCEReborn-Live-WiiU-Experimental-${tag}.rpx`;
  fetch(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`, { signal: AbortSignal.timeout(6000) })
    .then(response => response.ok ? response.json() : null)
    .then(result => {
      if (!result?.assets?.some(asset => asset.name === assetName && asset.state === 'uploaded')) return;
      link.href = `https://github.com/${owner}/${repo}/releases/download/${tag}/${assetName}`;
      link.textContent = 'Download Wii U RPX';
    })
    .catch(() => {});
})();
