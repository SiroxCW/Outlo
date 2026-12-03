// The pages work without this script. It makes the comparison of the themes draggable, adds a
// button that copies the commands, and shows Fedora its own commands first.
document.documentElement.classList.add('js');

for (const frame of document.querySelectorAll('.compare-frame')) {
  const input = frame.querySelector('input');
  const update = () => frame.style.setProperty('--split', `${input.value}%`);
  input.addEventListener('input', update);
  update();
}

// Copying needs a secure page, which the website is.
if (navigator.clipboard) {
  for (const block of document.querySelectorAll('.commands')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Copy';
    button.addEventListener('click', async () => {
      const code = block.querySelector('code');
      try {
        await navigator.clipboard.writeText(code.textContent);
        button.textContent = 'Copied';
      } catch {
        // The browser did not allow it. The commands are selected instead, to copy by hand.
        getSelection().selectAllChildren(code);
        button.textContent = 'Selected';
      }
      button.classList.add('done');
      setTimeout(() => {
        button.textContent = 'Copy';
        button.classList.remove('done');
      }, 1600);
    });
    block.append(button);
  }
}

// Firefox on Fedora names the system. Nothing else tells the distribution.
if (/Fedora/.test(navigator.userAgent)) {
  const fedora = document.getElementById('tab-dnf');
  if (fedora) fedora.checked = true;
}
