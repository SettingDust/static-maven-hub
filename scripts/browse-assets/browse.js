const el = id => document.getElementById(id);
const field = el('q');
if (field) {
  const rows = [...document.querySelectorAll('.coords')];
  const filter = () => {
    const term = field.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.dataset.coordinate.toLowerCase().includes(term);
    el('empty').hidden = rows.some(row => !row.hidden);
  };
  field.addEventListener('input', filter);
  window.addEventListener('pageshow', filter);
}

const aside = document.querySelector('aside');
const repo = new URL('/maven/', location.origin).href;
const localHttp = location.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(location.hostname);
const repository = {
  g: `repositories {\n    maven("${repo}")${localHttp ? ' { isAllowInsecureProtocol = true }' : ''}\n}`,
  m: `<repositories>\n  <repository>\n    <id>static-maven-hub</id>\n    <url>${repo}</url>\n  </repository>\n</repositories>`,
};
const gav = aside.dataset.gav;
const [group, artifact, version] = gav.split(':');
const dependency = {
  g: `dependencies {\n    implementation("${gav}")\n}`,
  m: `<dependencies>\n  <dependency>\n    <groupId>${group}</groupId>\n    <artifactId>${artifact}</artifactId>\n    <version>${version}</version>\n  </dependency>\n</dependencies>`,
};
function select(language) {
  el('code').textContent = [aside.dataset.repo === 'true' && repository[language], gav && dependency[language]].filter(Boolean).join('\n\n');
  for (const id of ['g','m']) el(id).setAttribute('aria-pressed', String(id === language));
  el('msg').textContent = '';
}
for (const id of ['g','m']) el(id).addEventListener('click', () => select(id));
select('g');

async function copy(element, status, label = '') {
  try {
    await navigator.clipboard.writeText(element.textContent);
    status.textContent = ('Copied ' + label).trim();
  } catch {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = 'Text selected. Copy it manually.';
  }
}
el('copy').addEventListener('click', () => copy(el('code'), el('msg')));
for (const button of document.querySelectorAll('.reveal')) {
  button.addEventListener('click', () => {
    const panel = el(button.getAttribute('aria-controls'));
    panel.inert = !panel.inert;
    button.setAttribute('aria-expanded', String(!panel.inert));
    panel.querySelector('[role=status]').textContent = '';
  });
}
for (const button of document.querySelectorAll('.copy-sum')) {
  button.addEventListener('click', () => copy(button.nextElementSibling, button.closest('.values').querySelector('[role=status]'), button.previousElementSibling.textContent));
}
