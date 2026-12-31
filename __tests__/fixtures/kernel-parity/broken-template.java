#set( $symbol_pound = '#' )
#set( $symbol_dollar = '$' )
#set( $symbol_escape = '\' )
package ${package};

import ${package}.service.${serviceName};
import java.util.Map;

/**
 * Generated from the archetype: ${artifactId}.
 */
public class ${className} extends ${baseClass} {
  private final ${serviceName} service = new ${serviceName}();
  private static final String NAME = "${artifactId}";

  public ${className}() {
    super(NAME);
  }

  public Map<String, Object> handle(${requestType} request) {
    log.info("handling {}", request);
    return service.process(request).toMap();
  }
}

class Helper {
  static int twice(int x) { return x * 2; }
  void use() { Helper.twice(1); }
}
