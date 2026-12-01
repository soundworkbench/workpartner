const api = window.wpTopbar;
const button = document.getElementById('access');
let action = 'openSettings';
let pushed = false;

function render(view) {
  document.getElementById('brand').textContent = view.brand;
  document.getElementById('label').textContent = view.label;
  document.getElementById('gear').toggleAttribute('hidden', view.action === 'emergencyStop');
  button.dataset.state = view.state;
  button.title = view.title;
  action = view.action;
}

button.addEventListener('click', () => {
  if (action === 'emergencyStop') api.emergencyStop();
  else api.openSettings();
});
// Subscribe before reading, and never overwrite a newer push with an older read response.
api.onState(view => { pushed = true; render(view); });
api.read().then(view => { if (!pushed && view) render(view); }).catch(() => {});
