// Exercise the user gesture that reveals failure/consent details inside the
// closed shadow root, while checking that the default view stays minimal.
export async function expandCompactFailure(session) {
  const deadline = Date.now() + 60_000;
  while (true) {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const placeholder = nodes.some(node => node.name?.value === "<X>");
    const toggle = nodes.find(node => node.role?.value === "button" && node.name?.value === "查看详情");
    if (placeholder && toggle?.backendDOMNodeId) {
      const { object } = await session.send("DOM.resolveNode", { backendNodeId: toggle.backendDOMNodeId });
      const result = await session.send("Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: `function() {
          const panel = this.closest("section");
          if (!panel.classList.contains("compact") || panel.querySelector("main")?.textContent !== "<X>" || panel.querySelector(".error, .editor, .remember-site")) throw new Error("Failure details opened without a click");
          this.click();
        }`,
        returnByValue: true
      });
      if (result.exceptionDetails) throw new Error("Failure/consent overlay was not compact before opening details");
      return;
    }
    if (Date.now() > deadline) throw new Error(`Compact failure/consent did not appear: ${nodes.map(node => node.name?.value ?? "").join(" ")}`);
    await new Promise(resolve => setTimeout(resolve, 75));
  }
}
