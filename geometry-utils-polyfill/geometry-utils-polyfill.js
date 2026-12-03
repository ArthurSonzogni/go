/**
 * CSSOM View GeometryUtils Polyfill
 * Spec: https://drafts.csswg.org/cssom-view/#the-geometryutils-interface
 * ChromeStatus: https://chromestatus.com/feature/6015941766807552
 *
 * Implements getBoxQuads(), convertQuadFromNode(), convertRectFromNode(), and
 * convertPointFromNode() on Document, Element, Text, and (if present)
 * CSSPseudoElement using only pre-existing web platform APIs.
 *
 * Security model (w3c/csswg-drafts#14170 / #14131):
 * Cross-document conversions require every frame along the frame-tree path
 * through the common ancestor to be same-origin; otherwise SecurityError is thrown.
 */

const VALID_BOXES = new Set(["content", "padding", "border", "margin"]);

function parsePx(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

function getDocumentOf(node) {
  if (!node) return null;
  if (node.nodeType === 9) return node; // Document
  if (node.ownerDocument) return node.ownerDocument;
  if (node.element && node.element.ownerDocument) return node.element.ownerDocument; // CSSPseudoElement
  return null;
}

function getWindowOf(node) {
  const doc = getDocumentOf(node);
  return doc ? doc.defaultView : null;
}

function isSameOriginWindow(winA, winB) {
  try {
    if (!winA || !winB) return false;
    if (winA === winB) return true;
    // Accessing .document throws SecurityError if cross-origin or opaque sandbox.
    const docA = winA.document;
    const docB = winB.document;
    return Boolean(docA && docB && winA.origin !== "null" && winA.origin === winB.origin);
  } catch {
    return false;
  }
}

/**
 * Enforces w3c/csswg-drafts#14131 (matching Blink's Frame::IsFrameTreePathSameOrigin):
 * every frame along the frame-tree path between winA and winB through their
 * common ancestor must be same-origin.
 */
export function assertSameOriginPath(winA, winB) {
  if (!winA || !winB) {
    throw new DOMException("Node is not attached to a browsing context.", "InvalidNodeTypeError");
  }
  if (winA === winB) {
    return winA;
  }

  const ancestorsA = [];
  let cur = winA;
  while (cur) {
    ancestorsA.push(cur);
    if (cur === cur.parent) break;
    if (!isSameOriginWindow(winA, cur.parent)) {
      break;
    }
    cur = cur.parent;
  }

  const setA = new Set(ancestorsA);
  cur = winB;
  while (cur) {
    if (!isSameOriginWindow(winA, cur)) {
      throw new DOMException(
        "Geometry conversion is not allowed across a cross-origin document boundary.",
        "SecurityError"
      );
    }
    if (setA.has(cur)) {
      return cur;
    }
    if (cur === cur.parent) break;
    cur = cur.parent;
  }

  throw new DOMException(
    "Geometry conversion is not allowed across a cross-origin document boundary.",
    "SecurityError"
  );
}

/**
 * Recovers subpixel border-box dimensions (avoiding offsetWidth/offsetHeight
 * integer rounding): solves the 2D AABB linear system from getBoundingClientRect()
 * when well-conditioned, falling back to getComputedStyle() (e.g. near ±45°).
 */
function getSubpixelBorderBoxSize(el, linearMatrix, rect) {
  const ow = el.offsetWidth || 0;
  const oh = el.offsetHeight || 0;

  if (linearMatrix && linearMatrix.is2D && rect && rect.width > 0 && rect.height > 0) {
    const aa = Math.abs(linearMatrix.a);
    const ab = Math.abs(linearMatrix.b);
    const ac = Math.abs(linearMatrix.c);
    const ad = Math.abs(linearMatrix.d);
    const det = aa * ad - ab * ac;
    if (Math.abs(det) > 1e-2) {
      const w = (ad * rect.width - ac * rect.height) / det;
      const h = (aa * rect.height - ab * rect.width) / det;
      if (w > 0 && h > 0 && (!ow || Math.abs(w - ow) <= 1.5) && (!oh || Math.abs(h - oh) <= 1.5)) {
        return { width: w, height: h };
      }
    }
  }

  const cs = el.ownerDocument.defaultView.getComputedStyle(el);
  const rawW = parseFloat(cs.width);
  const rawH = parseFloat(cs.height);
  if (Number.isFinite(rawW) && Number.isFinite(rawH)) {
    const isBorderBox = cs.boxSizing === "border-box";
    const w = isBorderBox
      ? rawW
      : rawW + parsePx(cs.paddingLeft) + parsePx(cs.paddingRight) +
        parsePx(cs.borderLeftWidth) + parsePx(cs.borderRightWidth);
    const h = isBorderBox
      ? rawH
      : rawH + parsePx(cs.paddingTop) + parsePx(cs.paddingBottom) +
        parsePx(cs.borderTopWidth) + parsePx(cs.borderBottomWidth);
    if ((!ow || Math.abs(w - ow) <= 1.5) && (!oh || Math.abs(h - oh) <= 1.5)) {
      return { width: w, height: h };
    }
  }

  return { width: ow || (rect ? rect.width : 0), height: oh || (rect ? rect.height : 0) };
}

/**
 * Computes the linear CSS transform chain (root -> el) and anchors the border-box
 * origin against getBoundingClientRect(). Exact for all 2D affine transforms,
 * flexbox, grid, sticky positioning, scroll containers, and open Shadow DOM.
 */
function getElementBorderBoxGeometry(el) {
  const win = el.ownerDocument.defaultView;
  const chain = [];
  let cur = el;
  while (cur && cur.nodeType === 1) {
    chain.push(cur);
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else {
      const root = cur.getRootNode && cur.getRootNode();
      cur = root && root.host ? root.host : null;
    }
  }
  chain.reverse();

  let matrix = new DOMMatrix();
  for (const node of chain) {
    const cs = win.getComputedStyle(node);
    const transform = cs.transform;
    if (transform && transform !== "none") {
      const originParts = (cs.transformOrigin || "0px 0px 0px").split(/\s+/);
      const ox = parsePx(originParts[0]);
      const oy = parsePx(originParts[1]);
      const oz = parsePx(originParts[2] || "0");
      matrix = matrix
        .translate(ox, oy, oz)
        .multiply(new DOMMatrix(transform))
        .translate(-ox, -oy, -oz);
    }
  }

  const rect = el.getBoundingClientRect();
  const { width: w, height: h } = getSubpixelBorderBoxSize(el, matrix, rect);
  const corners = [
    matrix.transformPoint(new DOMPoint(0, 0)),
    matrix.transformPoint(new DOMPoint(w, 0)),
    matrix.transformPoint(new DOMPoint(w, h)),
    matrix.transformPoint(new DOMPoint(0, h)),
  ];
  const minX = Math.min(...corners.map(c => c.x));
  const minY = Math.min(...corners.map(c => c.y));
  if (Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
    matrix = new DOMMatrix()
      .translate(rect.left - minX, rect.top - minY)
      .multiply(matrix);
  }
  return { matrix, width: w, height: h };
}

function getElementBorderBoxToViewportMatrix(el) {
  return getElementBorderBoxGeometry(el).matrix;
}

/**
 * Returns the DOMMatrix mapping |win|'s viewport coordinates up to
 * |ancestorWin|'s viewport coordinates across same-origin iframes.
 */
function getViewportToAncestorMatrix(win, ancestorWin) {
  let matrix = new DOMMatrix();
  let cur = win;
  while (cur && cur !== ancestorWin) {
    const frameEl = cur.frameElement;
    if (!frameEl) break;
    const cs = frameEl.ownerDocument.defaultView.getComputedStyle(frameEl);
    const contentOffset = new DOMMatrix().translate(
      parsePx(cs.borderLeftWidth) + parsePx(cs.paddingLeft),
      parsePx(cs.borderTopWidth) + parsePx(cs.paddingTop)
    );
    const frameMatrix = getElementBorderBoxToViewportMatrix(frameEl).multiply(contentOffset);
    matrix = frameMatrix.multiply(matrix);
    cur = cur.parent;
  }
  return matrix;
}

/**
 * Box-model edge insets relative to the element's border box.
 */
function getBoxInsets(el, boxType) {
  if (boxType === "border" || !el || el.nodeType !== 1) {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const cs = el.ownerDocument.defaultView.getComputedStyle(el);
  if (boxType === "margin") {
    return {
      top: -parsePx(cs.marginTop),
      right: -parsePx(cs.marginRight),
      bottom: -parsePx(cs.marginBottom),
      left: -parsePx(cs.marginLeft),
    };
  }
  const bTop = parsePx(cs.borderTopWidth);
  const bRight = parsePx(cs.borderRightWidth);
  const bBottom = parsePx(cs.borderBottomWidth);
  const bLeft = parsePx(cs.borderLeftWidth);
  if (boxType === "padding") {
    return { top: bTop, right: bRight, bottom: bBottom, left: bLeft };
  }
  return {
    top: bTop + parsePx(cs.paddingTop),
    right: bRight + parsePx(cs.paddingRight),
    bottom: bBottom + parsePx(cs.paddingBottom),
    left: bLeft + parsePx(cs.paddingLeft),
  };
}

function getNodeBoxToAncestorMatrix(node, boxType, ancestorWin) {
  const win = getWindowOf(node);
  const vpToAncestor = getViewportToAncestorMatrix(win, ancestorWin);

  if (node.nodeType === 9) {
    return vpToAncestor;
  }
  if (node.nodeType === 3) {
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const rect = range.getClientRects()[0] || range.getBoundingClientRect();
    return vpToAncestor.multiply(new DOMMatrix().translate(rect.left, rect.top));
  }
  if (node.nodeType === 1) {
    const borderToVp = getElementBorderBoxToViewportMatrix(node);
    const insets = getBoxInsets(node, boxType);
    return vpToAncestor
      .multiply(borderToVp)
      .multiply(new DOMMatrix().translate(insets.left, insets.top));
  }
  if (node.element && node.type) {
    const borderToVp = getElementBorderBoxToViewportMatrix(node.element);
    return vpToAncestor.multiply(borderToVp);
  }
  throw new TypeError("Unsupported GeometryNode.");
}

function transformRectToQuad(x, y, width, height, matrix) {
  return new DOMQuad(
    matrix.transformPoint(new DOMPoint(x, y)),
    matrix.transformPoint(new DOMPoint(x + width, y)),
    matrix.transformPoint(new DOMPoint(x + width, y + height)),
    matrix.transformPoint(new DOMPoint(x, y + height))
  );
}

export function getBoxQuads(node, options = {}) {
  const box = options.box || "border";
  if (!VALID_BOXES.has(box)) {
    throw new TypeError(`Invalid CSSBoxType: ${box}`);
  }
  const doc = getDocumentOf(node);
  const relativeTo = options.relativeTo || doc;
  const commonWin = assertSameOriginPath(getWindowOf(node), getWindowOf(relativeTo));

  const targetToAncestor = getNodeBoxToAncestorMatrix(relativeTo, "border", commonWin);
  const ancestorToTarget = targetToAncestor.inverse();
  const vpToTarget = ancestorToTarget.multiply(
    getViewportToAncestorMatrix(getWindowOf(node), commonWin)
  );

  if (node.nodeType === 9) {
    const win = node.defaultView;
    return [transformRectToQuad(0, 0, win.innerWidth, win.innerHeight, vpToTarget)];
  }

  if (node.nodeType === 3) {
    const range = doc.createRange();
    range.selectNodeContents(node);
    return Array.from(range.getClientRects()).map(r =>
      transformRectToQuad(r.left, r.top, r.width, r.height, vpToTarget)
    );
  }

  if (node.nodeType === 1) {
    const clientRects = Array.from(node.getClientRects());
    if (clientRects.length === 0) {
      return [];
    }
    const insets = getBoxInsets(node, box);
    if (clientRects.length === 1) {
      const geom = getElementBorderBoxGeometry(node);
      const borderToTarget = vpToTarget.multiply(geom.matrix);
      const w = geom.width || clientRects[0].width;
      const h = geom.height || clientRects[0].height;
      return [
        transformRectToQuad(
          insets.left,
          insets.top,
          Math.max(0, w - insets.left - insets.right),
          Math.max(0, h - insets.top - insets.bottom),
          borderToTarget
        ),
      ];
    }
    return clientRects.map(r =>
      transformRectToQuad(
        r.left + insets.left,
        r.top + insets.top,
        Math.max(0, r.width - insets.left - insets.right),
        Math.max(0, r.height - insets.top - insets.bottom),
        vpToTarget
      )
    );
  }

  if (node.element && node.type) {
    const cs = doc.defaultView.getComputedStyle(node.element, node.type);
    if (!cs || cs.content === "none") {
      return [];
    }
    const m = ancestorToTarget.multiply(getNodeBoxToAncestorMatrix(node, box, commonWin));
    return [transformRectToQuad(0, 0, parsePx(cs.width), parsePx(cs.height), m)];
  }

  return [];
}

function getConversionMatrix(toNode, fromNode, options = {}) {
  const fromBox = options.fromBox || "border";
  const toBox = options.toBox || "border";
  if (!VALID_BOXES.has(fromBox) || !VALID_BOXES.has(toBox)) {
    throw new TypeError("Invalid CSSBoxType.");
  }
  const commonWin = assertSameOriginPath(getWindowOf(fromNode), getWindowOf(toNode));
  const fromMatrix = getNodeBoxToAncestorMatrix(fromNode, fromBox, commonWin);
  const toMatrix = getNodeBoxToAncestorMatrix(toNode, toBox, commonWin);
  return toMatrix.inverse().multiply(fromMatrix);
}

export function convertPointFromNode(toNode, point, fromNode, options = {}) {
  const m = getConversionMatrix(toNode, fromNode, options);
  const p = new DOMPoint(point?.x ?? 0, point?.y ?? 0, point?.z ?? 0, point?.w ?? 1);
  return m.transformPoint(p);
}

export function convertRectFromNode(toNode, rect, fromNode, options = {}) {
  const m = getConversionMatrix(toNode, fromNode, options);
  return transformRectToQuad(
    rect?.x ?? 0,
    rect?.y ?? 0,
    rect?.width ?? 0,
    rect?.height ?? 0,
    m
  );
}

export function convertQuadFromNode(toNode, quad, fromNode, options = {}) {
  const m = getConversionMatrix(toNode, fromNode, options);
  const toPt = (p) => new DOMPoint(p?.x ?? 0, p?.y ?? 0, p?.z ?? 0, p?.w ?? 1);
  return new DOMQuad(
    m.transformPoint(toPt(quad?.p1)),
    m.transformPoint(toPt(quad?.p2)),
    m.transformPoint(toPt(quad?.p3)),
    m.transformPoint(toPt(quad?.p4))
  );
}

export function installGeometryUtilsPolyfill(globalObj = globalThis, { force = false } = {}) {
  const targets = [
    globalObj.Element,
    globalObj.Document,
    globalObj.Text,
    globalObj.CSSPseudoElement,
  ].filter(Boolean);

  for (const ctor of targets) {
    const proto = ctor.prototype;
    if (force || !proto.getBoxQuads) {
      proto.getBoxQuads = function (options) {
        return getBoxQuads(this, options);
      };
    }
    if (force || !proto.convertPointFromNode) {
      proto.convertPointFromNode = function (point, from, options) {
        return convertPointFromNode(this, point, from, options);
      };
    }
    if (force || !proto.convertRectFromNode) {
      proto.convertRectFromNode = function (rect, from, options) {
        return convertRectFromNode(this, rect, from, options);
      };
    }
    if (force || !proto.convertQuadFromNode) {
      proto.convertQuadFromNode = function (quad, from, options) {
        return convertQuadFromNode(this, quad, from, options);
      };
    }
  }
}
