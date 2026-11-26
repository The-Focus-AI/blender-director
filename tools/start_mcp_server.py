import bpy

def _ensure():
    scene = bpy.context.scene
    if hasattr(scene, "blendermcp_auto_start_server"):
        scene.blendermcp_auto_start_server = True
    srv = getattr(bpy.types, "blendermcp_server", None)
    if not (srv and getattr(srv, "running", False)):
        try:
            bpy.ops.blendermcp.start_server()
        except Exception as e:
            print("start_server note:", e)
    return None

bpy.app.timers.register(_ensure, first_interval=1.0)
