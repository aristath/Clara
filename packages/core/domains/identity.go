package domains

import (
	identity "github.com/aristath/go-identity"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Editors and proposal helpers receive the same canonical SOUL module ordering.
func identityWire(value identity.Reply) *j.Object {
	reply := wireObject(value)
	if reply.Get("error") != nil {
		return reply
	}
	var canonical func(any) error
	canonical = func(value any) error {
		switch value := value.(type) {
		case []any:
			for _, item := range value {
				if err := canonical(item); err != nil {
					return err
				}
			}
		case *j.Object:
			if definition := value.Get("soulDefinition"); definition != nil {
				ordered, err := identity.CanonicalDefinition(definition)
				if err != nil {
					return err
				}
				value.Set("soulDefinition", ordered)
			}
		}
		return nil
	}
	if err := canonical(reply.Get("result")); err != nil {
		return j.New("error", err.Error(), "code", "SOUL_VALIDATION")
	}
	return reply
}

func identityRead(q identity.Request) (any, error) {
	reply := identity.Run(q)
	if _, err := identityResult(reply); err != nil {
		return nil, err
	}
	value := identityWire(reply)
	return value.Get("result"), nativeError(stringValue(value.Get("error")), 400)
}
