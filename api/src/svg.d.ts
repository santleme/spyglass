declare module "*.svg" {
  const markup: string;
  export default markup;
}

declare module "*.css" {
  const text: string;
  export default text;
}

declare module "*.ico" {
  const bytes: ArrayBuffer;
  export default bytes;
}
