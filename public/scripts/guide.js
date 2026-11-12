// The in-product guide: the panel, and the walkthrough.
//
// The panel's content is already in the page — see views/partials/guide.hbs —
// so this file does three things and no more:
//
//   * opens and closes the panel
//   * scrolls to, and briefly marks, the control a suggested next step names
//   * walks the tour steps one at a time, pointing at each real control
//
// Everything it needs is read out of the DOM. There is no configuration here
// and no copy: a change to what the guide says is a change to a file in
// config/guide, which is the whole point of the feature.
//
// **A step whose element is not on the page is skipped, silently.** A tour
// that stops on a missing element is worse than a tour with one fewer step,
// and selectors drift — a class gets renamed and nobody thinks of the guide.
// So the tour is filtered against the live document when it starts, not when
// it was written, and it only runs if something is left.

(function guide() {
  'use strict';

  var root = document.querySelector('[data-guide]');
  if (!root) {
    return;
  }

  var panel = root.querySelector('[data-guide-panel]');
  var launcher = root.querySelector('[data-guide-open]');
  var spot = root.querySelector('[data-guide-spot]');

  /* ------------------------------------------------------------------ *
   * The panel
   * ------------------------------------------------------------------ */

  function isOpen() {
    return panel && !panel.hidden;
  }

  function openPanel() {
    if (!panel) {
      return;
    }
    panel.hidden = false;
    root.classList.add('is-open');
    if (launcher) {
      launcher.setAttribute('aria-expanded', 'true');
    }
    // Focus the panel itself rather than the first control: the first thing
    // here is prose, and jumping a screen reader to a button skips it.
    var title = panel.querySelector('.guide-panel__title');
    if (title) {
      title.setAttribute('tabindex', '-1');
      title.focus({ preventScroll: true });
    }
  }

  function closePanel(returnFocus) {
    if (!panel) {
      return;
    }
    panel.hidden = true;
    root.classList.remove('is-open');
    if (launcher) {
      launcher.setAttribute('aria-expanded', 'false');
      if (returnFocus) {
        launcher.focus();
      }
    }
  }

  if (launcher) {
    launcher.addEventListener('click', function onLauncher() {
      if (isOpen()) {
        closePanel(false);
      } else {
        openPanel();
      }
    });
  }

  root.addEventListener('click', function onClose(event) {
    if (event.target.closest('[data-guide-close]')) {
      closePanel(true);
    }
  });

  /* ------------------------------------------------------------------ *
   * Pointing at a control
   * ------------------------------------------------------------------ */

  // A selector from a configuration file reaches querySelector, which throws
  // on a malformed one. A typo in a help text must not take the page's
  // scripting down with it.
  function find(selector) {
    if (!selector) {
      return null;
    }
    try {
      return document.querySelector(selector);
    } catch (error) {
      return null;
    }
  }

  /**
   * Scroll an element into the middle of the viewport and mark it.
   *
   * The mark is a class rather than an inline outline, so the colours come
   * from the stylesheet and work in both themes.
   */
  function reveal(element) {
    if (!element) {
      return;
    }
    element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    element.classList.add('guide-pointed');
    window.setTimeout(function clear() {
      element.classList.remove('guide-pointed');
    }, 2600);
  }

  // The suggested next step, when it names something already on this screen.
  root.addEventListener('click', function onGoto(event) {
    var trigger = event.target.closest('[data-guide-goto]');
    if (!trigger) {
      return;
    }
    var target = find(trigger.getAttribute('data-guide-goto'));
    if (!target) {
      return;
    }
    closePanel(false);
    reveal(target);
    // A blade link, a tab or a disclosure is a thing to press, not only a
    // thing to look at — so press it. Anything else is left alone: scrolling
    // somebody to a form field and typing in it for them is not help.
    if (target.hasAttribute('data-blade-link') || target.getAttribute('role') === 'tab') {
      target.click();
    } else if (typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  });

  /* ------------------------------------------------------------------ *
   * The walkthrough
   * ------------------------------------------------------------------ */

  var steps = [];
  var index = -1;

  function collectSteps() {
    var nodes = root.querySelectorAll('[data-guide-step]');
    var found = [];
    Array.prototype.forEach.call(nodes, function each(node) {
      var element = find(node.getAttribute('data-guide-selector'));
      if (!element) {
        return;
      }
      var titleNode = node.querySelector('.guide-step__title');
      var bodyNode = node.querySelector('.guide-step__body');
      found.push({
        element: element,
        title: titleNode ? titleNode.textContent.trim() : '',
        body: bodyNode ? bodyNode.textContent.trim() : ''
      });
    });
    return found;
  }

  /**
   * Put the bubble beside its element, or below it when there is no room.
   *
   * Clamped to the viewport on both axes, because an element near the right
   * edge would otherwise push the bubble off-screen and take the page's
   * horizontal scroll with it.
   */
  function place(element) {
    var box = element.getBoundingClientRect();
    var bubble = spot.getBoundingClientRect();
    var margin = 14;

    // Below the element by preference, above it when there is no room there.
    var top = box.bottom + margin;
    if (top + bubble.height > window.innerHeight - margin) {
      top = box.top - bubble.height - margin;
    }

    var left = box.left;

    // Then clamped inside the viewport on both axes, at both ends.
    //
    // Without the upper clamp the bubble follows an element that is still
    // off-screen — while a smooth scroll is in flight, or when the scroll
    // never lands at all because the tab is in the background and animations
    // are throttled — and the reader is told there is a step they cannot see.
    // A bubble that stays on screen while the page catches up is the failure
    // mode worth having.
    spot.style.top = clamp(top, margin, window.innerHeight - bubble.height - margin) + 'px';
    spot.style.left = clamp(left, margin, window.innerWidth - bubble.width - margin) + 'px';
  }

  function clamp(value, low, high) {
    // `low` wins when the bubble is taller than the space, which keeps the
    // top of it — the step number and title — visible rather than the bottom.
    return Math.max(low, Math.min(value, Math.max(low, high)));
  }

  /**
   * Keep the bubble beside its element until the scroll has finished.
   *
   * `scrollIntoView({behavior: 'smooth'})` returns immediately and animates
   * afterwards, so a single placement reads the element's position before it
   * has arrived and leaves the bubble where the element used to be — which on
   * a long page means off-screen entirely. There is no reliable "scrolled"
   * event across the containers this runs in (the shell scrolls its own main
   * element, not the window), so the bubble is re-placed on every frame for
   * as long as a smooth scroll can plausibly take, and then left alone.
   */
  var settleUntil = 0;

  function settle() {
    if (index < 0 || !steps[index]) {
      return;
    }
    place(steps[index].element);
    if (Date.now() < settleUntil) {
      window.requestAnimationFrame(settle);
    }
  }

  function clearMarks() {
    var marked = document.querySelectorAll('.guide-pointed');
    Array.prototype.forEach.call(marked, function each(node) {
      node.classList.remove('guide-pointed');
    });
  }

  function endTour(returnFocus) {
    index = -1;
    clearMarks();
    if (spot) {
      spot.hidden = true;
    }
    root.classList.remove('is-touring');
    if (returnFocus && launcher) {
      launcher.focus();
    }
  }

  function showStep(next) {
    if (next < 0 || next >= steps.length) {
      endTour(true);
      return;
    }
    index = next;
    var step = steps[index];

    clearMarks();
    step.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    step.element.classList.add('guide-pointed');

    spot.querySelector('[data-guide-spot-count]').textContent =
      'Step ' + (index + 1) + ' of ' + steps.length;
    spot.querySelector('[data-guide-spot-title]').textContent = step.title;
    spot.querySelector('[data-guide-spot-body]').textContent = step.body;

    var back = spot.querySelector('[data-guide-spot-back]');
    var forward = spot.querySelector('[data-guide-spot-next]');
    back.disabled = index === 0;
    forward.textContent = index === steps.length - 1 ? 'Done' : 'Next';

    spot.hidden = false;
    // Placed after it is visible: a hidden element measures zero, so a bubble
    // positioned while hidden lands in the wrong place on the first step and
    // the right one thereafter, which is a confusing bug to look at.
    place(step.element);
    settleUntil = Date.now() + 800;
    window.requestAnimationFrame(settle);
    // `preventScroll`, and it is not cosmetic. The page sets
    // `scroll-behavior: smooth`, so the scroll above is still animating when
    // this runs — and focusing an element scrolls it into view, which cancels
    // that animation and leaves the step's element exactly where it was, with
    // the bubble pointing off-screen at it.
    forward.focus({ preventScroll: true });
  }

  function startTour() {
    steps = collectSteps();
    if (steps.length === 0 || !spot) {
      return;
    }
    closePanel(false);
    root.classList.add('is-touring');
    showStep(0);
  }

  var startButton = root.querySelector('[data-guide-tour]');
  if (startButton) {
    startButton.addEventListener('click', startTour);
    // Nothing on the page to point at, so the walkthrough would be a button
    // that does nothing. The written list below it still reads fine.
    if (collectSteps().length === 0) {
      startButton.hidden = true;
    }
  }

  if (spot) {
    spot.addEventListener('click', function onSpot(event) {
      if (event.target.closest('[data-guide-spot-next]')) {
        showStep(index + 1);
      } else if (event.target.closest('[data-guide-spot-back]')) {
        showStep(index - 1);
      } else if (event.target.closest('[data-guide-spot-end]')) {
        endTour(true);
      }
    });
  }

  // Re-place the bubble when the page moves under it. Reading one step is
  // enough time for a lazy image to load and shift the layout.
  //
  // Scroll is listened for in the capture phase on the document, because
  // scroll does not bubble: the application shell scrolls its own `main`
  // element rather than the window, so a listener on `window` would never
  // hear the scroll that matters.
  document.addEventListener('scroll', function onScroll() {
    if (index >= 0 && steps[index]) {
      place(steps[index].element);
    }
  }, { capture: true, passive: true });

  window.addEventListener('resize', function onResize() {
    if (index >= 0 && steps[index]) {
      place(steps[index].element);
    }
  }, { passive: true });

  /* ------------------------------------------------------------------ *
   * Keyboard
   * ------------------------------------------------------------------ */

  document.addEventListener('keydown', function onKey(event) {
    if (event.key === 'Escape') {
      if (index >= 0) {
        endTour(true);
      } else if (isOpen()) {
        closePanel(true);
      }
      return;
    }
    if (index < 0) {
      return;
    }
    if (event.key === 'ArrowRight') {
      showStep(index + 1);
    } else if (event.key === 'ArrowLeft' && index > 0) {
      showStep(index - 1);
    }
  });
}());
