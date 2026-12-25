declare module 'verovio/wasm' {
  const createVerovioModule: () => Promise<unknown>;
  export default createVerovioModule;
}
declare module 'verovio/esm' {
  export class VerovioToolkit {
    constructor(module: unknown);
    setOptions(o: Record<string, unknown>): void;
    loadData(data: string): boolean;
    getMEI(options?: Record<string, unknown>): string;
    getPageCount(): number;
    renderToTimemap(options?: Record<string, unknown>): string | unknown[];
    renderToSVG(page?: number, xmlDeclaration?: boolean): string;
  }
}
