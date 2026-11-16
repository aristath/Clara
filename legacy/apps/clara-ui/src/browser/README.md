# Browser communication and presentation

These JavaScript modules belong to Clara's native interface. They handle HTTP
and live-stream transport, editable browser state and content presentation. Go
serves the interface and owns authorization, persisted state and domain decisions.

Settings defaults and editable fields come from the settings owner's JSON data.
The settings form asks Go to normalize its editable payload before publication;
sound graph feedback uses the existing Go sound resolver without playback.
Model capability selection and SOUL validation remain in their native owners.

Declaration files describe the current browser API for TypeScript test and
operator tooling. They do not execute in the application or validate persisted
records. Keep them aligned with the JavaScript API and remove descriptions with
their last current caller. Browser libraries and asset-building tools retain
only their actual roles.
