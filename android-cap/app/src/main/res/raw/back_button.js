// Android Back: closes what is open on top, using the web app's own close functions.
// Returns "handled", or "exit" when nothing is open and the shopping list is showing.
// If a function no longer exists on the site, the entry is skipped.
(function () {
  var fns = {
    'confirm-delete-overlay': 'closeConfirmDelete', 'bp-more': 'closeBpMore', 'ip-preview-overlay': 'closeIpPreview',
    'bp-overlay': 'closeBrandPicker', 'pm-overlay': 'closeProductModal', 'mp2-overlay': 'closeMp2',
    'price-detail-overlay': 'closePriceDetail', 'sd-overlay': 'closeStoreDetail', 'bc-overlay': 'closeBasketCompare',
    'notif-overlay': 'closeNotifications', 'fd-overlay': 'closeFilterDrawer', 'fd-drawer': 'closeFilterDrawer',
    'gs-overlay': 'closeGroupSheet', 'gs-sheet': 'closeGroupSheet',
    'addr-overlay': 'closeManualAddressModal', 'scanner-overlay': 'closeScanner', 'admin-overlay': 'closeAdminOverlay',
    'import-overlay': 'closeImportModal', 'loc-dropdown': 'closeLocDropdown'
  };
  function visible(el) {
    if (/sheet$|drawer$/.test(el.id) && !el.classList.contains('show')) return false;   // parked below the screen
    var s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none' && el.getClientRects().length > 0;
  }
  function closer(el) {
    if (el.id === 'app-confirm-overlay') return function () { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); };
    if (el.id === 'nav-chooser') { var c = el.querySelector('[data-nav="cancel"]'); return c && function () { c.click(); }; }
    if (el.id === 'group-dropdown') return function () { document.body.click(); };
    var f = window[fns[el.id]];
    if (typeof f === 'function') return function () { f(); };
    if (el.classList.contains('overlay') && typeof window.closeOL2 === 'function') return function () { window.closeOL2(el.id); };
    return null;
  }
  var ids = Object.keys(fns).concat(['app-confirm-overlay', 'nav-chooser', 'group-dropdown']).map(function (id) { return '#' + id; });
  var open = Array.prototype.filter.call(document.querySelectorAll(ids.concat('.overlay.show').join(',')), function (el) {
    return visible(el) && closer(el);
  });
  // The window the user sees on top is the one that would receive a touch.
  var top = null, topZ = -1;
  [0.5, 0.85, 0.15].forEach(function (y) {
    var hit = top ? null : document.elementFromPoint(innerWidth / 2, innerHeight * y);
    if (hit) top = open.filter(function (el) { return el.contains(hit); }).pop() || null;
  });
  if (!top) open.forEach(function (el) {
    var z = parseInt(getComputedStyle(el).zIndex, 10) || 0;
    if (z >= topZ) { top = el; topZ = z; }
  });
  if (top) { closer(top)(); return 'handled'; }
  var main = document.getElementById('main-screen');
  if (main && main.classList.contains('active') && typeof window.setTab === 'function') {
    var results = Array.prototype.filter.call(document.querySelectorAll('[onclick^="backToResults"]'), visible)[0];
    if (results) { results.click(); return 'handled'; }
    var list = document.getElementById('tab-all');
    if (list && !list.classList.contains('active')) { window.setTab('all'); return 'handled'; }
  }
  return 'exit';
})();
