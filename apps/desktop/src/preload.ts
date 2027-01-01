import { contextBridge } from "electron";

contextBridge.exposeInMainWorld("cominutes", {
  version: "0.1.0",
});
