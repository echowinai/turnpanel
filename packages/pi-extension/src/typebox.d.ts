// pi resolves "typebox" for extensions (its loader aliases it), so the package
// is not a dependency here. Only what this extension uses is declared.
declare module "typebox" {
  interface Schema {
    readonly _schema: unique symbol;
  }
  export const Type: {
    Object(properties: Record<string, Schema>, options?: { description?: string }): Schema;
    String(options?: { description?: string }): Schema;
    Number(options?: { description?: string }): Schema;
    Unknown(options?: { description?: string }): Schema;
    Boolean(options?: { description?: string }): Schema;
    Literal(value: string): Schema;
    Union(schemas: Schema[], options?: { description?: string }): Schema;
    Optional(schema: Schema): Schema;
  };
}
