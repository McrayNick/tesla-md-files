'use strict';

const axios = require('axios');
const ytdlp = require('./ytdlp');

const TIMEOUT_MS = Number(process.env.YT_API_TIMEOUT_MS) || 40000;

const KEITH_HOSTS = [
  process.env.KEITH_API,
  'https://keithhostdeploysite-22l75uk5-ff0ccc337078.herokuapp.com',
  'https://keithhostdeploysite-t3pgatgm-21717a2c2837.herokuapp.com',
]
  .filter(Boolean)
  .map((host) => host.replace(/\/+$/, ''))
  .filter((host, index, all) => all.indexOf(host) === index);

const keith = (path) => KEITH_HOSTS.map((host, index) => ({
  name: index === 0 ? 'keith' : `keith${index + 1}`,
  url: (link) => `${host}${path}?url=${encodeURIComponent(link)}`,
}));

const extraApis = (value) => String(value || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((template, index) => ({
    name: `api${index + 1}`,
    url: (link) => (template.includes('{url}')
      ? template.replace('{url}', encodeURIComponent(link))
      : `${template}${template.includes('?') ? '&' : '?'}url=${encodeURIComponent(link)}`),
  }));

const XCASPER_HOST = (process.env.XCASPER_API || 'https://ytv.xcasper.space').replace(/\/+$/, '');
const XCASPER_KBPS = process.env.XCASPER_AUDIO_KBPS || '128';
const XCASPER_P = process.env.XCASPER_VIDEO_P || '360';

const youtubeId = (link) => {
  const match = String(link || '').match(/(?:[?&]v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/);
  return match ? match[1] : null;
};

const xcasper = (kind) => ({
  name: 'xcasper',
  direct: true,
  url: (link) => {
    const id = youtubeId(link);
    if (!id) return null;
    const query = kind === 'audio' ? `format=mp3&bitrate=${XCASPER_KBPS}` : `format=mp4&quality=${XCASPER_P}`;
    return `${XCASPER_HOST}/api/download/${id}?${query}`;
  },
});

const AUDIO_PROVIDERS = [...keith('/download/audio'), ...extraApis(process.env.YT_AUDIO_APIS), xcasper('audio')];
const VIDEO_PROVIDERS = [...keith('/download/mp4'), ...extraApis(process.env.YT_VIDEO_APIS), xcasper('video')];

const IMAGE = /\.(jpe?g|png|webp|gif|svg)(\?|$)/i;
const YOUTUBE_PAGE = /youtube\.com|youtu\.be|ytimg\.com/i;

function collectUrls(node, found = []) {
  if (!node) return found;
  if (typeof node === 'string') {
    if (/^https?:\/\//i.test(node)) found.push(node);
  } else if (Array.isArray(node)) {
    node.forEach((item) => collectUrls(item, found));
  } else if (typeof node === 'object') {
    Object.values(node).forEach((value) => collectUrls(value, found));
  }
  return found;
}

function readAnswer(body) {
  if (!body || typeof body !== 'object') return null;
  const urls = [...new Set(collectUrls(body))].filter((u) => !YOUTUBE_PAGE.test(u) && !IMAGE.test(u));
  if (urls.length === 0) return null;

  urls.sort((a, b) => (/mp3|mp4|audio|download|dl|\.m4a/i.test(b) ? 1 : 0) - (/mp3|mp4|audio|download|dl|\.m4a/i.test(a) ? 1 : 0));
  const result = body.result && typeof body.result === 'object' ? body.result : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const title = result.title || (result.metadata && result.metadata.title) || data.title || body.title || null;
  return { url: urls[0], title };
}

async function fromProviders(link, providers, failures) {
  for (const provider of providers) {
    try {
      const target = provider.url(link);
      if (!target) throw new Error('not a YouTube link');
      if (provider.direct) {
        const probe = await axios.get(`${target}&info=1`, { timeout: TIMEOUT_MS, validateStatus: () => true });
        if (probe.status < 200 || probe.status >= 300) throw new Error(`HTTP ${probe.status}`);
        if (probe.data && typeof probe.data === 'object' && (probe.data.error || probe.data.success === false)) {
          throw new Error(String(probe.data.error || 'the API refused the request'));
        }
        return { url: target, title: null, source: provider.name, cleanup: async () => { } };
      }
      const response = await axios.get(target, { timeout: TIMEOUT_MS, validateStatus: () => true });
      if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
      const answer = readAnswer(response.data);
      if (!answer) throw new Error('no download link in the reply');
      return { ...answer, source: provider.name, cleanup: async () => { } };
    } catch (error) {
      failures.push(`${provider.name}: ${error.message || error}`);
    }
  }
  return null;
}

async function getAudio(link, providers = AUDIO_PROVIDERS, local = ytdlp.downloadAudio) {
  const failures = [];
  const answer = await fromProviders(link, providers, failures);
  if (answer) return answer;

  if (local) {
    try {
      const { file, cleanup } = await local(link);
      return { url: file, title: null, source: 'yt-dlp', cleanup };
    } catch (error) {
      failures.push(`yt-dlp: ${error.message || error}`);
    }
  }
  throw new Error(`no audio source worked (${failures.join('; ')})`);
}

async function getVideo(link, providers = VIDEO_PROVIDERS) {
  const failures = [];
  const answer = await fromProviders(link, providers, failures);
  if (answer) return answer;
  throw new Error(`no video source worked (${failures.join('; ')})`);
}

module.exports = { getAudio, getVideo, readAnswer, collectUrls, youtubeId, AUDIO_PROVIDERS, VIDEO_PROVIDERS, KEITH_HOSTS };
